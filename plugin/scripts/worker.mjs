#!/usr/bin/env node
// Pendulum worker job: one Objective, one branch, one PR.
//   node scripts/worker.mjs --repo OWNER/NAME --issue N [--checkout DIR] [--usage-dir DIR]
// Steps: doctor's job checks; checkout pendulum/<issue> from the default branch;
// write the plugin's skills and agent definitions into the checkout (git-excluded);
// setup and the lockfile's install; render the task card and $PENDULUM_IN, and launch the
// harness headless under a wall clock; read what it left in $PENDULUM_OUT (lib/handoff.mjs),
// push its commits and open or update the PR from pr.md, the plan comment from plan.md;
// run the repository's validation as Pendulum's own pass (the listed commands in order, up
// to the first red; each red goes back to the same harness while its fix passes make
// progress, no fixed count of passes); decide the exit (delivered, question, blocked); move the
// card, set the label, draft/comment/request as the exit says; write usage/events.jsonl
// and usage/result.json for the artifact. The harness writes nothing to GitHub.
// First: a sealed start's credentials, from their pipe into this process's memory (lib/sealed-env.mjs).
import "./lib/sealed-env.mjs";
import { agentServicePorts, pinRunnerGit } from "./lib/claude-runner.mjs";
import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dropOwned, privateTmp, writeOwn } from "./lib/fsafe.mjs";
import { join, resolve } from "node:path";
import { STAGE_RECORD } from "./stage-host.mjs";
import { PLUGIN_ROOT, branchIdentity, branchSettings, checkoutState, endInstall, handoverFollow, installChoice, installCommand, installDeps, installPlugin, installTools, lockfilesDigest, openScratchMedia, runnerFileEnv, runSetup, stageRegeneration, worktreeTree } from "./lib/checkout.mjs";
import { LIMIT, UsageLimitReached, credentialEnv, gatewaySession, harnessVersion, runHarness, carveDriftReserve, passMaxUsd, scrubbedEnv } from "./lib/harness.mjs";
import { getPr, mirrorComments, addLabels, rest as restCall, upsertComment, findPr, getIssue, getRepo, listComments, listReviews, listTimeline, primeWriters, readWatched, markReady } from "./lib/github.mjs";
import { commandFailed, log, mask, parseArgs, redactSecrets, resolveInputs, setOutput, splitValidation } from "./lib/inputs.mjs";
import { blockCommands, commandsDigest } from "./lib/commands-resume.mjs";
import { useObjectiveZone } from "./lib/clock.mjs";
import { unknownRuns, unpricedCodex } from "./lib/usage.mjs";
import { sameRepo, REVIEW_LABEL, issueRepo, openChildrenOf, outsideAcceptance, unpushedRef, resumeReason, conflictFiles, rebaseCost, copilotCount, costByPhase, stageSpendLine, usdText, acceptanceEntries, awaitedExit, decideExit, exitValidation, validationOutweighs, decisionsRead, planAskedOf, planDecidedOf, protectedTouched, sessionCapNote, setupPaths, sumSpend, isSelf, restartedAt, causelessBlock, causelessAgain, continueBrief, unfinishedBlock, withFirstNote, pooled } from "./lib/logic.mjs";
import { recordOnPr, TASK_CARD_TEMPLATE, checkoutStep, servedSilent, applyExit as applyExitNow, appliedExit, endStep, stateCard, buildPrompt, commitAuthor, openAccess, configureGit, crashed, diedRetry, doctorBlock, earlyOutageEnd, exitStep, runnerToolsEnd, outageFirst, exitRecord, gitIdentity, harnessAsker, lastPass, PLAN_LEDGER_FAILED, planCheckAtExit, planFixChanged, lastMessage, liveActivity, maskMarked, objectiveDecisions, observe, postHandedOff, postValidated, progressReporter, rebaseExitLine, recordMergeable, recordResolution, remainingMs, reviewScope, restoreTranscript, saveAgentTranscript, saveTranscript, stageThreads, stopStage, stoppedEnd, stoppedRebase, unreadNow, validationLoop, handsToReview, workValidation, writeUsage, onCancel, cancelledEnd, stageProgressRun } from "./lib/session.mjs";
import { drive } from "./lib/steps.mjs";
import { stageFailed, stageSetup, stagePush } from "./lib/stage.mjs";
import { eventPayload, usageSeal } from "./lib/seal.mjs";
import { baseWaitBlock, baseWaitEnd, baseWaitFor } from "./lib/base-wait.mjs";
import { openBaseRuns } from "./lib/base-runs.mjs";
import { openSharedReds } from "./lib/shared-reds.mjs";
import { DRAFT_LABEL, MEMORY_PAUSE, RESTART_LABEL, claimExit, onPause, stagePause, stopExit, draftActivationHold, goTrust, labelTrust, objectiveReader, commitExit, confirmRunning, holdIfStopped, parked, stageBuiltOn, stageCause, stopText, blockersOn, blockersUnread, watchObjective, withBlockers, stageStopSignal, stageStopped } from "./lib/stop.mjs";
import { openOutbox } from "./lib/outbox.mjs";
import { stageRegenerated } from "./lib/regenerated.mjs";
import { moveRecorder, sendBacksOf, sentBackAt } from "./lib/updates.mjs";
import { allowAgentEnv, keepStore } from "./lib/agent.mjs";
import { jobChecks, stageScripts } from "./doctor.mjs";
import { routeInputs, stageMoves } from "./lib/accounts.mjs";
import { routeLimits } from "./lib/route-holds.mjs";
import { accountGate, authorGate, choiceGate, objectiveTrusted, planGate, startTime, trustedIssue } from "./lib/objective-trust.mjs";
import { stageStart } from "./lib/objective-cap.mjs";
import { compareReader, readerPick, ranWith, reviewerStageEnv, stageEfforts } from "./lib/choice.mjs";
import { agentUser, exec, handed } from "./lib/proc.mjs";
import { backend, spendInProgress } from "./lib/backend.mjs";
import { GitRefusal, openStageHosts, prepareClone, srtConfined } from "./lib/local.mjs";
import { outageMet, stopWaiting, unreachable } from "./lib/network.mjs";
import { beginStage, endLease, keepLease, takePick } from "./lib/act.mjs";
import { askReview } from "./lib/labels.mjs";
import { askAhead, sameMoment } from "./lib/moment.mjs";
import { randomBytes } from "node:crypto";
import { JUDGE_SCHEMA, draftOf, groupIn, groupMark, groupNote, judgePrompt } from "./lib/project-group.mjs";
import { compareChildren, ISSUE_READS } from "./lib/project-review.mjs";
import { COMPARE_STEP, compare, compareAsked, compareAsks, compareIn, compareMark, compareNote, compareQuestion, linesLeft, otherProjects, ownNote } from "./lib/project.mjs";
import { BLOCKER_EVENT, builtOnName, endsBuiltAhead, stackOf, writeAhead } from "./lib/ahead.mjs";
import { EXIT_KINDS, aheadOf, aheadRefs, closesWith, epochIn, exitsOf, ledgerOf, mergedPartsOf, settle as settleState, writeExit, setHolder, stageHolder, self, waitFields } from "./lib/reconcile.mjs";
import { donePrs, exitFromOut, sanitize, handoverCarrier, handoverChecker, finishHandover, refusedExit, handoverStep, handoverExit, handoverRebase, handoverUpFront, openHandoff, planOf, reviewsCover, postNote, publishPr, writeLedger, builtOnPr, pathChecksOnPr, prFooter } from "./lib/handoff.mjs";
import { PLAN_FILE, claimOf, leftAfter, parsePlan, partsBlock, keptLine, planExit, planProofsIn } from "./lib/ledger.mjs";
import { askKey, decidedEntries, lateQuestion, proofFacts, proofQuestion, reaskedUnprovable, unprovable } from "./lib/proofs.mjs";
import { plannedHandovers } from "./lib/handover.mjs";
import { openTriage, pendulumKeys, triageGoal } from "./lib/triage.mjs";
import { missingSecretsFix, openWorkerSecrets, packShellSecrets } from "./lib/worker-secrets.mjs";
import { ciRequests } from "./lib/ci-request.mjs";
import { lfsRequests } from "./lib/lfs-request.mjs";
import { openStageRequests } from "./lib/stage-requests.mjs";
import { closeWorkerRelay, openWorkerRelay } from "./lib/worker-relay.mjs";
import { CALL_LOG, stageBlockCause, stageBlockReason } from "./lib/gateway-relay.mjs";
import { GOALS, openDrift } from "./lib/drift.mjs";
import { stageTime } from "./lib/stage-time.mjs";
import { openFenceCheck } from "./lib/fence-check.mjs";
import { openLfsCheck } from "./lib/lfs.mjs";
import { openProgressCheck } from "./lib/fix-progress.mjs";
import { crossOs, crossOsChecks } from "./lib/cross-os.mjs";
import { CHECK_ATTR, openPathChecks, pathChecks } from "./lib/path-checks.mjs";
import { EXIT_FILE, checkoutDraft, conflictBrief, conflictUpdate, draftFiles, droppedBrief, droppedRedoBlock, exitSince, manualConflict, manualMergeFix, manualUpdate, mergeUpdate, recordConflict, pushFields, pushUpdate, resolveMerge, unpushedSaid } from "./lib/update.mjs";
import { referenceReader } from "./lib/uses.mjs";
import { answerAtStart, openAnswerCheck, reopenQuestion } from "./lib/answer-check.mjs";
import { declaredQuestion, planNeeds as planNeedsOf, plannedRepos, repliedRepos } from "./lib/one-repo.mjs";
import { hostQuestion, plannedHosts } from "./lib/plan-hosts.mjs";
import { judgedAnswers, openPlanAnswerCheck } from "./lib/plan-answer.mjs";
import { CLEAN_REFUSED, checkoutHolds, continuePrompt, decisionsFed, enterStage, installEnd, interruptedSource, furtherOf, keptPassStart, keptPrompt, loginOf, pauseRecord, recordSourceAttempt, restoreWorkSource } from "./lib/continue.mjs";
import { openEditCheck } from "./lib/edit-check.mjs";
import { faultsMarker, openSandboxCheck, stageFaultKinds, stageFaults, stageReds, stageStreams } from "./lib/faults.mjs";
import { deciderKind, settleDecisionCosts } from "./lib/decider.mjs";
import { flushDecisionSpend } from "./lib/decision-spend.mjs";
import { cleanFetch, keepSeed, seedOf, seedable } from "./lib/seed.mjs";
import { HOSTED_LABEL } from "./lib/adapters/decider.mjs";

/** Every exit this stage applies waits while a stop of its Objective is under way: the stop's own exit stands (stop.mjs). */
// `beforeExit`: the stage's last read of its issue (stop.mjs confirmRunning), once its watch runs. A stop racing an exit
// already being applied ends nothing (stop.mjs commitExit); a state label that exit put back is the dispatcher's to tidy.
let beforeExit = null;
// A stage's exit, once it is committed to (a stop that came first parks it).
const settleExit = async () => {
  await holdIfStopped();
  await beforeExit?.();
  if (!commitExit()) await parked();
};
// The exit the stage applied last (session.mjs appliedExit), for its exit line's "what to do" (endStep).
let lastApplied = null;
// Whether this stage is a send-back's rebase (rebase mode): its exit records say so (reconcile.mjs exitRecord `rebase`).
let rebasing = false;

/**
 * The usage fields of a work stage a cancel ends (session.mjs cancelledEnd), from what the stage knows then (`s`): the
 * progress comment's run, else the stage's own (session.mjs stageProgressRun: its job's run, before the comment exists),
 * the account it runs on, what it ran (`ran`, choice.mjs ranWith), its harness and model, its passes and its billing.
 */
export const cancelFields = (s, env = process.env) => ({ progressRun: s.progress?.runId ?? stageProgressRun(env), ran: s.ran, account: env.PENDULUM_STAGE_ACCOUNT ?? null, spendInProgress: spendInProgress(), harness: s.inputs.harness, model: s.inputs.model, passes: s.passes, credentialBasis: s.credentialBasis, billing: s.billing, reentry: s.reentry, rerun: s.rerun, workerKey: s.relay ? s.relay.totals() : null });

/**
 * The work stage's answer check (lib/answer-check.mjs answerAtStart), before anything is set up: when the writer
 * comments since the Question this stint resumes give no decision, the stage commits to its exit (`settle`), puts the
 * Objective back to Question with its notice (reopenQuestion) and ends with a Question (`finish`), which a local loop
 * holds for an answer (lib/local.mjs stopHold). A notice that cannot be written Blocks instead, naming why: a Question
 * with no notice since its label would never resume on a comment. Returns whether the stage ended here.
 */
export async function answerGuard({ repo, issue, check, decisions, label, appId = null, opts, prepare = null, block, settle = settleExit, finish }) {
  const answer = await answerAtStart({ repo, issue, check, decisions, label, appId, opts, prepare });
  if (!answer.open) return false;
  log(`answer check: ${answer.open}; the Question stays open`);
  await settle();
  try {
    await reopenQuestion(repo, { issue, notice: answer.notice, label }, opts);
  } catch (e) {
    const code = Number.isInteger(e?.status) ? `HTTP ${e.status}` : String(e?.message || e).slice(0, 120);
    const reason = `the comments since the Question give no decision on it, but its notice could not be written on the issue (${code}), so no comment would resume it`;
    log(reason);
    await block({ reason, cause: "pendulum" }).catch((x) => log(`exit: ${String(x?.message || x).slice(0, 120)}`));
    await finish("blocked", reason);
    return true;
  }
  await finish("question", answer.open, { whole: answer.whole === true });
  return true;
}

/** A stop before the worker commits to its exit leaves the hand-over untouched. */
export function* workExitSteps(st, pending) {
  yield { await: holdIfStopped() };
  yield { await: beforeExit?.(true) };
  yield* pending.post(st);
}

/** A Block always carries the stage's latest open PR, even when a gate supplies none. Questions choose their own. */
export function workExit({ issue, pr, inputs }, fields) {
  const exit = { exit: "blocked", notify: inputs.notify, stage: "work", ...fields, issue, maxParts: inputs.maxParts };
  if (exit.exit === "blocked") exit.pr = pr;
  return exit;
}

export async function workStopped({ repo, issue, token, inputs }, st, { issueData }, on) {
  // A person's stop (lib/stop.mjs stopCause) runs nothing and spends nothing: a draft (pendulum:draft, its Objective
  // label on or not), an issue closed or with its Objective label off, a restart pending (the dispatcher restarts it
  // from its current text first), an open issue that blocks it (#1467: its relations read above, where GitHub counts
  // any). A pick of this stage the stop met ends as a stage stopped while it ran ends (#1326):
  // its lease taken over (act.mjs takePick), a `stopped` exit record, the lease released and the Objective left
  // stopped (session.mjs stoppedEnd), so reconcile reads a stop, never a lost stage. With no pick it holds nothing.
  const stop = stageCause(issueData, inputs.objectiveLabel);
  if (stop) {
    const skip = stop === "draft" ? `a draft (${DRAFT_LABEL})` : stop === "restart" ? `a restart is pending (${RESTART_LABEL})` : stop === "blocked" ? stopText(stop) : `not an open ${inputs.objectiveLabel} issue`;
    log(stop === "draft" ? `#${issue} is a draft (${DRAFT_LABEL}); Pendulum never runs a draft; nothing to do` : stop === "restart" ? `#${issue} has ${RESTART_LABEL}: the dispatcher restarts it first; nothing to do here` : stop === "blocked" ? `#${issue} is ${skip}; nothing to do here` : `#${issue} is not an open ${inputs.objectiveLabel} issue; nothing to do`);
    st.leased = await on.takePick(repo, issue, "work", stop, token).catch((e) => {
      log(`#${issue}: its pick's lease could not be taken over (${String(e?.message || e).slice(0, 120)}); it expires into the lost-stage rule`);
      return null;
    });
    if (st.leased) await on.stoppedEnd({ cause: stop, label: inputs.objectiveLabel, repo, issue, finish: on.finish, opts: token });
    else await on.finish("skipped", skip);
    return null;
  }
  return true;
}

export async function workBegin({ repo, issue, token, inputs, deadlineAt }, st, { issueData, aheadNotes, startEvents, startPr, aheadHeld, built }, on) {
  // The Objective's facts, reconciled: this stage starts only when its work is the next action, and under its lease
  // (act.mjs beginStage), which whoever picked it handed over (the dispatcher's job, a local loop) or it takes now.
  // One count for the lease, the progress card and the decision after install. With both an open PR
  // and open sub-issues, only the mirror can rule out a rebase (workSendBack), after the lease write.
  const children = openChildrenOf(issueData);
  const compares = children.open > 0;
  const begun = await on.beginStage(repo, issue, "work", token, { compares: startPr && compares ? undefined : compares, read: { issue: issueData, comments: aheadNotes, events: startEvents, openPr: startPr, label: inputs.objectiveLabel, maxParts: inputs.maxParts }, left: () => remainingMs(deadlineAt) });
  if (!begun.ok) {
    log(`#${issue}: ${begun.skip}; nothing to do here`);
    // Held by another to this stage's deadline: its wait is recorded, so reconcile starts the stage again.
    if (begun.waiting) await on.finish("waiting", begun.skip, null, null, begun.waiting);
    else {
      st.quiet = begun.quiet === true;
      await on.finish("skipped", begun.skip);
    }
    return null;
  }
  st.leased = begun.who;
  st.pr = startPr;
  // Built ahead, its blockers or its records not read: whether the one it is built on is still open, or what it is
  // built on, is unknown, so the stage does nothing, on that blocker's code or off it, and leaves no fact; the next
  // pick reads them again. Under its lease, which the end gives back.
  if (aheadHeld) {
    const what = built.unread ? "what it is built ahead on could not be read (a record's author could not be checked)" : "its Blocked-by dependencies could not be read";
    log(`#${issue}: ${what}; nothing to do here`);
    await on.finish("skipped", what);
    return null;
  }
  st.stopLease = on.keepLease(repo, issue, st.leased, "work", token, { onLost: (other) => st.progress.lost(other) });
  st.progress.compares = compares;
  return { begun, children };
}

export async function workReady({ repo, issue, token, inputs }, { begun, agentError }, on) {
  // The dispatcher's admission can be stale by the time a queued job begins. The timeline this stage began on (read
  // again after a wait for the lease) serves for admission and for the plan clock, before reading the text's author and starting any work.
  const events = begun.facts.events ?? (await on.listTimeline(repo, issue, token));
  const mayGo = on.labelTrust(repo, token);
  const activationHold = await on.draftActivationHold(events, issue, inputs.objectiveLabel, mayGo);
  if (activationHold) {
    await on.finish("skipped", activationHold);
    return null;
  }

  // A runner that could not install the harness's sandbox tools (#1001): an outage Block before any harness or model
  // call, which the dispatcher relaunches on a new runner (session.mjs runnerToolsEnd).
  const noTools = on.runnerToolsEnd();
  if (noTools) {
    log(`blocked: ${noTools.reason}`);
    await on.block(noTools).catch((x) => log(`the runner's Block could not be written: ${String(x?.message || x).slice(0, 120)}`));
    await on.finish("blocked", noTools.reason);
    return null;
  }

  // No agent uid on this runner (no sudo, no systemd): an admitted run Blocks here.
  if (agentError) {
    const block = doctorBlock([agentError]);
    await on.block(block);
    await on.finish("blocked", block.reason);
    return null;
  }
  return { events, mayGo };
}

export async function workGates({ repo, issue, token, inputs, args, local }, st, { issueData, events, mayGo, textTrust, prNow }, on) {
  const labeledAt = await startTime(events, inputs.objectiveLabel, goTrust(events, issue, mayGo), issueData);
  // Only text a writer wrote reaches a harness (objective-trust.mjs): the stage acts on the title and body read with their
  // author, last editor and latest title renamer, and Blocks before any harness when one cannot push and is not a pinned
  // maintainer.
  const trusted = await on.authorGate({ repo, issue, issueData, notify: inputs.notify, opts: token, apply: on.gateExit, check: () => textTrust });
  if (!trusted.ok) {
    log(trusted.reason);
    await on.finish("blocked", trusted.reason);
    return null;
  }
  issueData = trusted.issueData;

  // The harness and models this Objective runs on (objective-trust.mjs choiceGate): its harness and model labels, read
  // with the text, over the repository's defaults; a label no writer applied, two of one kind, a model the harness cannot
  // run, or a harness other than the one this stage was prepared for Blocks before any harness.
  const chosen = await on.choiceGate({ repo, issue, labels: trusted.labels, args, pr: prNow, notify: inputs.notify, opts: token, apply: on.gateExit, stage: "work" });
  if (!chosen.ok) {
    log(chosen.reason);
    await on.finish("blocked", chosen.reason);
    return null;
  }
  Object.assign(inputs, chosen.inputs);
  st.chosenLabels = chosen.labels;
  const readerChoice = compareReader({ args, choice: chosen.choice });
  // A foundation Objective (`pendulum:foundation`): its rebased PR keeps its review only when that covers the foundation pass.
  const foundation = !!chosen.foundation;
  // The hosts its approved `pendulum:host:` labels open, for this stage's sandboxes alone (local.mjs openStageHosts).
  openStageHosts(chosen.hosts);
  if (chosen.hosts.length) log(`this Objective's host labels open ${chosen.hosts.join(", ")} to its sandboxes`);
  // The account it runs on off local mode (objective-trust.mjs accountGate, #267): the one its labels pick, when the
  // repository declares accounts, must be the one whose credential this stage was given, or it Blocks before any harness.
  const acct = await on.accountGate({ repo, issue, harness: inputs.harness, labels: trusted.labels, local, pr: prNow, notify: inputs.notify, opts: token, apply: on.gateExit, stage: "work" });
  if (acct.wait) {
    log(acct.wait);
    await on.finish("skipped", acct.wait);
    return null;
  }
  if (!acct.ok) {
    log(acct.reason);
    await on.finish("blocked", acct.reason);
    return null;
  }
  st.progress.ran(ranWith(inputs, st.chosenLabels, process.env.PENDULUM_STAGE_ACCOUNT, "work"));
  st.limits = local || !acct.account ? null : routeLimits({ repo, issue, stage: "work", harness: inputs.harness, account: acct.account, pinned: acct.pinned, opts: token });
  if (st.limits) LIMIT.elsewhere = st.limits.elsewhere;
  if (st.limits) LIMIT.hold = st.limits.hold;
  // Automatic choice picked the account: a limit with no reset ends the stage, to move the Objective or Block (#332).
  LIMIT.moves = stageMoves({ local, limits: st.limits, pinned: acct.pinned });
  // An account label with no accounts declared for this route does nothing: the progress says so, once.
  // With the stage's first write, not one of its own: the stage does not know yet whether it is a send-back's rebase.
  if (acct.note) st.progress.note(acct.note, { step: "setup", account: acct.note });
  if (chosen.labels.length) log(`this Objective's labels choose ${chosen.labels.join(", ")}: ${inputs.harness}${inputs.model ? ` ${inputs.model}` : ""}`);
  return { issueData, labeledAt, trusted, readerChoice, foundation };
}

export async function workCapacity({ inputs, repo, issue, token, keeper, app, pendulumTree }, st, { prNow }, on) {
  // 2. Doctor's job checks, for the harness this Objective runs on: a misconfigured repository Blocks with one line, not a run.
  const checks = await on.jobChecks({ inputs, repo, token: keeper.token, app, checkout: pendulumTree, notice: !!st.access.notice });
  const failed = checks.filter((c) => c.status === "FAIL");
  for (const c of checks) log(`${c.status} ${c.name}${c.detail ? `: ${c.detail}` : ""}${c.fix && c.status !== "PASS" ? ` — fix: ${c.fix}` : ""}`);
  if (failed.length) {
    // The rows decide the Block (doctorBlock): each failing check named once, and the step its row names as the fix.
    const block = doctorBlock(failed);
    await on.block(block);
    await on.finish("blocked", block.reason);
    return null;
  }
  // The stage's start read (lib/objective-cap.mjs stageStart): whether it is the first stage after a Block, and the
  // Objective-wide dollar cap (max_objective_usd): its known spend at or past it, this stage starts nothing and the
  // Objective Blocks naming the cap and the total.
  const capped = await on.stageStart({ inputs, repo, issue, pr: prNow, opts: token, apply: on.gateExit, stage: "work", self: `work:${st.progress.runId}` });
  st.afterBlock = capped.afterBlock;
  st.prBefore = !!prNow;
  if (!capped.ok) {
    log(capped.reason);
    await on.finish("blocked", capped.reason);
    return null;
  }
  return true;
}

export async function workPlanGate({ repo, issue, token, inputs, records, tmp }, st, { prNow, labeledAt, trusted }, on) {
  const { issueData } = trusted;
  // The decision calls (lib/decider.mjs): with a gateway key the gateway answers them, without one this stage's
  // harness on its login; either way each call's spend is in the stage's usage, and the drift advisory spends only its
  // own reserve of max_usd: one decision stage for all of them. Their env is the harness's own once the stage
  // builds it (step 5); before that, for the edit check and the answer check at the stage's start, the env every child
  // starts from with a credential read of their own (readyDecisionEnv), only when one asks the harness.
  const decision = { env: null };
  const decisionStage = { harness: inputs.harness, model: inputs.model, env: () => decision.env ?? {}, record: (r) => records.push(r) };
  st.sandboxCheck = openSandboxCheck({ inputs, stage: decisionStage });
  // The drift reserve (harness.mjs carveDriftReserve): carved out of max_usd before any pass runs, when a decider can
  // answer here; every pass cap below is `passCap()`, max_usd less what the reserve has not spent.
  carveDriftReserve(inputs.maxUsd, { on: deciderKind({ inputs }).name !== "off" });
  const passCap = () => passMaxUsd(inputs.maxUsd);
  // That early read, once: never the passes' own, since federate() returns a key with no expiry and the passes read theirs
  // as they start (step 5), never one minted before setup and install. Masked like `cred` in everything the stage saves.
  const readyDecisionEnv = async () => {
    if (decision.env) return;
    const early = await on.credentialEnv({ harness: inputs.harness, credential: inputs.credential, inputs });
    st.decisionCred = early.env;
    st.credentialBilling ??= early.billing;
    st.progress.billing(st.credentialBilling);
    for (const v of Object.values(st.decisionCred)) mask(v);
    decision.env = { ...scrubbedEnv(process.env, { CI: "true", TMPDIR: st.access.agent ? st.access.agent.tmp : tmp.agent }), ...st.decisionCred };
  };
  // The edit check (lib/edit-check.mjs): on decision_route off nothing is read for it.
  const editCheck = async () => {
    if (inputs.decisionRoute === "off") return openEditCheck({ inputs });
    try {
      await readyDecisionEnv();
    } catch (e) {
      log(`edit check: ${inputs.harness}'s credential could not be read (${String(e?.message || e).slice(0, 160)}); only ${HOSTED_LABEL} can answer it`);
      return openEditCheck({ inputs });
    }
    return openEditCheck({ inputs, stage: decisionStage });
  };
  // The text its plan was made from (objective-trust.mjs planGate), before anything acts on the text: changed since, with
  // no label applied after the last work stage started from it, the stage Blocks; with one, the plan is made again from
  // this text. An edit by people who vouch for it is judged first (the edit check): wording only keeps the plan.
  // The edit check's line goes out with the stage's first write (progress.note): the stage does not know yet whether it is
  // a send-back's rebase.
  const planned = await on.planGate({ repo, issue, sha: trusted.sha, text: { title: issueData.title, body: issueData.body, labels: trusted.labels }, editedAt: trusted.editedAt, labeledAt, work: true, pr: prNow, objectiveLabel: inputs.objectiveLabel, notify: inputs.notify, opts: token, apply: on.gateExit, stage: "work", check: editCheck, progress: st.progress.note });
  if (!planned.ok) {
    log(planned.reason);
    await on.finish("blocked", planned.reason);
    return null;
  }
  if (planned.state === "replan") log("the Objective's text changed since its plan and the label was applied again after it: the plan is made again from the new text");
  // The text a paused pass is held to (continue.mjs): the plan's own when this text is that plan's (the same, or an edit the
  // edit check kept), so a kept edit does not discard the pause; else the text read now.
  const planText = planned.state === "same" && planned.record?.sha256 ? planned.record.sha256 : trusted.sha;

  // One repository per Objective (lib/one-repo.mjs): a body that names another repository (declaredQuestion) is a
  // Question before any branch work or harness spend. An open PR the Objective already has goes back to a draft with
  // it, as on every Question: the dispatcher sends no draft back for a rebase (logic.mjs staleDecision), so a
  // conflicting PR does not restart this worker, and ask again, on every tick.
  const named = declaredQuestion(issueData.body, { source: repo, label: inputs.objectiveLabel });
  if (named) {
    log(`plan-time Question: ${named}`);
    const asking = await on.findPr(repo, `pendulum/${issue}`, token).catch(() => null);
    await on.block({ pr: asking, exit: "question", reason: named, stage: "work", askOnIssue: true });
    await on.finish("question", named);
    return null;
  }
  // The answer check (lib/answer-check.mjs), first thing once the stage's decider exists: a stint that resumes a Question
  // goes on only when the writer comments since it give a decision, so one that does not costs no branch, no Running
  // mark, no setup, no install, no hand-off and no relay. A send-back resumes no Question, nor does the rebase of a
  // Question's PR marked ready (its review answers it); a relaunch or a continued
  // pause finds its comment's verdict kept on the issue and asks nothing.
  const answerCheck = openAnswerCheck({ inputs, stage: decisionStage });
  const readyDecisions = async () => {
    if (decision.env || answerCheck.asked().name !== "harness") return true;
    try {
      await readyDecisionEnv();
      return true;
    } catch (e) {
      log(`answer check: the stage's credential is not ready (${String(e?.message || e).slice(0, 160)}); the comment resumes the Question unjudged`);
      return false;
    }
  };
  const decisionsNow = () => on.objectiveDecisions(repo, { issue, prNumber: prNow?.number ?? null }, token);
  if (await on.answerGuard({ repo, issue, check: answerCheck, decisions: decisionsNow, label: inputs.objectiveLabel, appId: inputs.appId || process.env.PENDULUM_NOTICE_APP_ID || null, opts: token, prepare: readyDecisions, block: on.block, finish: (exit, reason, { whole = false } = {}) => on.finish(exit, reason, null, null, null, null, whole) })) return null;
  return { decision, decisionStage, passCap, planned, planText, decisionsNow };
}

export async function workBranch({ repo, issue, token, inputs, tmp, deadlineAt, protectedList, usageDir, pendulumTree, keeper, app }, st, { prNow, stack, built, aheadPhase }, on) {
  // 3. Branch, plugin, git identity. Pendulum's git runs only in its own mirror (lib/outbox.mjs); what the agent's
  // checkout needs (the default branch, the Objective's branch, Pendulum's rebase) reaches it as a bundle, and every git
  // command there runs in the agent's sandbox (backend.mjs sandbox.git).
  // The progress card, on the issue before the checkout is prepared (#1072, session.mjs checkoutStep): the mirror, the
  // branch and a Git LFS download can take many minutes, and an Objective marked Running showed nothing meanwhile.
  // A stage whose Objective has a PR may be a send-back's rebase, which only the mirror says: its card names no kind
  // until then (progress.kindPending), so none of its writes says Work before Rebase (#617).
  if (prNow) st.progress.kindPending();
  const [preparing, repoData, identity] = await Promise.all([on.checkoutStep(st.progress), on.getRepo(repo, token), on.gitIdentity(app, keeper.getter)]);
  const defaultBranch = repoData.default_branch || "main";
  const branch = `pendulum/${issue}`;
  // The env every child starts from, sandbox settings included. No GitHub token reaches a child: on Actions the agent
  // reads with its own read-only token; locally nothing.
  const childBase = scrubbedEnv(process.env, { CI: "true", TMPDIR: st.access.agent ? st.access.agent.tmp : tmp.agent, ...branchIdentity(branch) });
  let outbox;
  try {
    outbox = await on.openOutbox({ branch, defaultBranch, regenerate: inputs.regenerate, stack, ahead: built, checkout: st.checkout, remote: `https://github.com/${repo.full}.git`, token: keeper.getter, agentEnv: childBase, seed: st.access.agent ? join(pendulumTree, ".git") : null, local: backend().name === "local", sandboxed: true, srt: srtConfined(inputs.harness, process.env), protectedList, toolchain: setupPaths(inputs, { env: process.env, roots: [st.checkout] }), toolchainPaths: inputs.toolchainPaths, setup: inputs.setup, setupContext: { env: process.env, roots: [st.checkout] }, deadlineAt, base: tmp.pendulum, recordDir: usageDir, install: inputs.install });
    outbox.beforePush = stagePush({ repo, issue, token, progress: st.progress, stage: "work" }, st, on.listComments, beforeExit);
  } catch (e) {
    // The head it was to be built on is gone before anything was built on it: the record says so, and its blocker
    // stops the stage as it stops any other (stop.mjs confirmRunning).
    if (e.code === "stack-gone") {
      preparing.end();
      log(`${e.message}; nothing is built ahead`);
      await aheadPhase("dropped");
      stageBuiltOn(null);
      await on.finish("skipped", `${e.message}; nothing is built ahead`);
      return null;
    }
    if (e.code !== "ref-collision") throw e;
    preparing.end();
    log(e.message);
    await on.block({ reason: e.message, cause: "setup", stage: "branch" });
    await on.finish("blocked", e.message);
    return null;
  }
  const { base, resumed } = outbox;
  // #1451: a setup, install or validation a person's commit on the branch sets in Pendulum's workflow file is this stage's,
  // and what its setup and install run is guarded beside the default branch's.
  // #1481: a job whose workflow file is not the default branch's runs the default branch's setup, or, unreadable, none.
  const branchSet = await on.branchSettings(inputs, outbox, { local: backend().name === "local", context: { env: process.env, roots: [st.checkout] }, event: process.env.GITHUB_EVENT_NAME || "", workflowSha: process.env.GITHUB_WORKFLOW_SHA || "" });
  if (branchSet.block) {
    preparing.end();
    await on.block({ reason: branchSet.block.reason, cause: branchSet.block.cause, stage: "branch" });
    await on.finish("blocked", branchSet.block.reason);
    return null;
  }
  // Pendulum's own commits (its rebases and merges of the default branch) carry its identity.
  const botWho = commitAuthor(identity);
  outbox.author = botWho;
  const { known } = await on.configureGit(st.checkout, { ...identity, protectedList, outbox, credentialHelper: st.access.readHelper || null, env: childBase });
  await outbox.feed({}, { known });
  return { preparing, defaultBranch, branch, childBase, outbox, base, resumed, botWho };
}

export async function workCheckout({ inputs, local, usageDir }, st, { preparing, defaultBranch, branch, childBase, outbox, base, resumed, runGuards, planText, stacked, builtOn }, on) {
  // Local mode, the one decision on the reused clone (lib/continue.mjs enterStage): continue the work pass a usage limit
  // paused here, on its kept checkout, when the branch on GitHub, the newest restart record, the run of stages and the
  // Objective's text are all as the pause recorded them; else start fresh, its untracked leftovers cleaned in the clone's
  // sandbox (lib/local.mjs prepareClone).
  // Whatever an earlier stage or run left in a reused checkout (local mode) is discarded (outbox.mjs putOn).
  const sourceGuards = async () => ({ base: outbox.base, branch: outbox.expected() || "", ...(await runGuards()), text: planText });
  // #1595: a new branch's work an earlier stage of this run of the Objective could not push (its catch-up conflict
  // stopped the stage, update.mjs resolveMerge `keep`), kept in this clone: where this stage starts, on no branch on
  // GitHub still. Never work from before the newest restart (logic.mjs unpushedRef).
  const unpushedAt = async () => unpushedRef(branch, (await runGuards()).restart);
  const keepWork = local ? (sha) => unpushedAt().then((ref) => outbox.keepUnpushed(ref, sha)).catch(() => null) : null;
  const putOn = async () => {
    const keptRef = local && !resumed ? await unpushedAt().catch(() => null) : null;
    const onBranch = await outbox.putOn(`refs/remotes/origin/${resumed ? branch : defaultBranch}`, { keptRef });
    if (onBranch.kept) log(`${branch} is on no branch on GitHub: starting from the work an earlier stage kept in this clone as ${keptRef} (${onBranch.kept.slice(0, 7)})`);
    if (onBranch.code !== 0) throw commandFailed(`the checkout could not be put on ${branch}`, { code: onBranch.code, stderr: onBranch.error, mounts: onBranch.mounts });
  };
  // What an abandoned pass left untracked, once the checkout is on the branch: a clean that fails leaves it, and a
  // later `git add -A` could push it, so the stage Blocks (setup) rather than run on such a clone.
  const clean = () =>
    on.prepareClone(st.checkout, [], (inner) => exec(...backend(childBase).sandbox.git(inner, childBase), { env: childBase }), { fresh: true, strict: true }).catch((e) => {
      log(`the clone's leftovers could not be removed: ${String(e?.message || e).slice(0, 200)}`);
      throw Object.assign(new Error(CLEAN_REFUSED), { code: "clone-clean" });
    });
  let entry;
  if (local && inputs.harness !== "codex") on.recordSourceAttempt(join(usageDir, ".."), usageDir, {});
  try {
    entry = local
      ? await on.enterStage({
          ws: join(usageDir, ".."),
          own: usageDir,
          now: async () => ({ branch: outbox.expected() || "", ...(await runGuards()), text: planText, harness: inputs.harness, login: loginOf(inputs.harness) }),
          recover: inputs.harness === "codex" ? (last) => on.interruptedSource(join(usageDir, ".."), last, sourceGuards, outbox.keepInterruptedSource) : null,
          holds: (pause) => checkoutHolds((args) => outbox.agentGit(args), branch, pause),
          putOn,
          clean,
          restore: (from) => on.restoreTranscript({ checkout: st.checkout, workDir: join(usageDir, ".."), harness: inputs.harness, only: from }),
        })
      : await putOn();
  } catch (e) {
    if (e?.code !== "clone-clean") throw e;
    preparing.end();
    log(e.message);
    await on.block({ reason: e.message, cause: "setup", stage: "branch" });
    await on.finish("blocked", e.message);
    return null;
  }
  const continued = entry?.continue ? entry : null;
  if (entry?.reason) log(`the paused work pass in ${entry.from} is not continued: ${entry.reason}; starting fresh from the branch`);
  if (continued) log(`continuing the work pass paused in ${continued.from} on its kept checkout${continued.carry ? `, in a fresh session (${continued.carry})` : ""}`);
  log(stacked ? `branch ${branch} built ahead on ${builtOnName(builtOn)}'s PR #${builtOn.pr} at ${base.slice(0, 7)}, in place of ${defaultBranch}${resumed ? " (existing branch resumed)" : ""}` : `branch ${branch} from ${defaultBranch}@${base.slice(0, 7)}${resumed ? " (existing branch resumed)" : ""}`);
  return { sourceGuards, keepWork, entry, continued };
}

export async function workLfs({ repo, token, deadlineAt }, st, { preparing, branch, childBase, outbox, base, resumed }, on) {
  // Git LFS before any harness: filters set up in the checkout, the branch's objects handed over (outbox.mjs lfsSetup).
  const lfs = await outbox.lfsSetup(resumed ? outbox.expected() : base, { timeoutMs: remainingMs(deadlineAt), onProgress: preparing.onProgress });
  preparing.end();
  // Pendulum's own git work on the checkout is done: locally its git state is recorded, and checked before each harness start.
  backend(childBase).sandbox.pinGitState(childBase);
  // A runner's harness: the same state, put back before each start (lib/claude-runner.mjs), since the repository's
  // install and validation run as the agent outside the harness's sandbox.
  if (st.access.agent) await on.pinRunnerGit(st.checkout, childBase);
  if (lfs.used) log(!lfs.ok ? lfs.reason : lfs.warning ? `warning: ${lfs.warning}; the run goes on with pointer files` : "Git LFS: filters set up in the checkout, objects handed over");
  if (!lfs.ok) {
    await on.block({ reason: lfs.reason, cause: "setup", stage: "lfs" });
    await on.finish("blocked", lfs.reason);
    return null;
  }
  const openPr = resumed ? await on.findPr(repo, branch, token).catch(() => null) : null;
  if (resumed) st.pr = openPr;
  return { lfs, openPr };
}

export async function workRebase({ inputs, repo, issue, token }, st, { preparing, defaultBranch, branch, outbox, openPr, stacked, relationsUnread, aheadNow, aheadPhase }, on) {
  // Rebase mode: the dispatcher sent an In-review PR back because its branch fell behind the default
  // branch (no merge queue). Pendulum rebases in its own mirror, with no model; only a conflict goes to the harness.
  const scripts = await stageScripts(inputs, outbox, on, st.checkout);
  if (!scripts) return null;
  const rebase = { scripts, mode: false, start: outbox.start, conflict: false, rebasedTo: null, onto: null, resolutions: 0 };
  const regenerateAt = () => rebase.base || outbox.base;
  // Local mode keeps the machine's record of greens by tree (regenerated.mjs, #1222); a runner keeps none.
  const regeneration = inputs.regenerate ? on.stageRegeneration({ command: inputs.regenerate, fromWorkflow: inputs.regenerateFromWorkflow, outbox, at: regenerateAt, after: inputs.regenerateAfter, record: stageRegenerated({ repo: repo.full, inputs }) }) : null;
  // Only the dispatcher's send-back (its rebase marker on the PR) means "rebase and nothing else";
  // a relabel after a Question or Blocked exit brings new decisions and runs the harness.
  // Pendulum's own marker only (isSelf): a writer's pasted one is no send-back.
  if (openPr) await st.progress.self();
  // Read once: the covered record on it says what Pendulum's review covers (session.mjs coveredHead).
  const prComments = openPr ? await on.listComments(repo, openPr.number, token).catch(() => []) : [];
  // Only a notice naming the PR's head now (updates.mjs sentBackAt): an older one was answered by its stage's push, and a
  // resume since (#1321) is a work pass, with its conflict pass first when the branch conflicts.
  const sentBack = sentBackAt(prComments, issue, openPr?.head?.sha, isSelf);
  // Each move of the PR's branch onto the default branch this stage pushes goes on its progress comment and is counted
  // (#1127, updates.mjs moveRecorder): a send-back's update answered what its notice's record names; any other move
  // (Pendulum's update before the pass, its merge as it pushes, a pass's own merge) the default branch the PR had fallen
  // behind.
  const sendBack = sentBack ? (sendBacksOf(prComments, issue).filter((s) => s.from === openPr.head.sha).at(-1) ?? sendBacksOf(prComments, issue).at(-1) ?? null) : null;
  const waited = () => rebase.validating ? { on: "conflict" } : rebase.mode ? sendBack : null;
  const moved = on.moveRecorder({ repo, issue, branch: defaultBranch, progress: st.progress, prOf: () => st.pr?.number ?? openPr?.number ?? null, waited, notify: inputs.notify, log }, token);
  outbox.onMoved = (move) => {
    if (move?.onto) rebase.base = move.onto;
    return moved(move);
  };
  // A conflict of Pendulum's merge in a protected path, or one the agent's sandbox cannot write (#928): a person's to
  // resolve, never the agent's. The hand-over notice on the issue names the paths, and the stage Blocks. So does a
  // conflict no pass can resolve by editing text (outbox.mjs draft `person`: a binary file, a symlink, a rename).
  const protectedConflict = async (draft) => {
    const reason = await manualUpdate({ repo, issue, token, defaultBranch, branch }, draft, on.handoverRebase);
    if (!reason) return false;
    await on.block({ reason, fix: manualMergeFix(defaultBranch, branch), cause: "work", stage: "rebase" });
    await on.finish("blocked", reason);
    return true;
  };
  // A send-back's update (#1206): Pendulum's clean rebase, else its merge (outbox.mjs update); the merge's conflicts
  // left in a draft for the conflict pass (`rebaseDraft`), the checkout put on it once setup and the install have run on
  // the branch's own tree (step 4), never on one with conflict markers in a manifest.
  rebase.draft = null;
  // The draft a resumed work pass's update left conflicted (#1321): its conflict pass runs before the work pass.
  rebase.firstDraft = null;
  // Built ahead, its blocker closed (#1729): `since`, the commit the branch is still built on, read from its history
  // (outbox.mjs builtOnOf), never from the record's phase. Pendulum's update counts the branch's own commits from it
  // by itself (box.update); here it says only that this update is the move onto the default branch, for the records.
  // A branch built on nothing is on the default branch already, and no branch means nothing was built.
  const since = stacked ? null : await outbox.carried();
  // Its blockers could not be read: open or closed is unknown, so nothing is moved off a blocker's code on a guess.
  if (since && relationsUnread) {
    preparing.end();
    await on.finish("skipped", `${branch} holds commits it was built ahead on and its Blocked-by dependencies could not be read`);
    return null;
  }
  // History does not say which commits under the branch are its own and which its blocker's (outbox.mjs builtOnAt:
  // a person fast-forwarded one branch to the other, or nothing comes after the commit it is built on): moving it
  // could empty its PR or land its blocker's commits, so a person decides.
  if (since && (await outbox.builtOnUnsure())) {
    preparing.end();
    const reason = `history does not say which commits of ${branch} before ${since.slice(0, 7)} are its own and which its blocker's pull request's, so Pendulum moves nothing onto ${defaultBranch}`;
    const fix = `Fix by putting the commits that are this Objective's own on a branch from \`origin/${defaultBranch}\` and pushing it as \`${branch}\`, or restart the Objective.`;
    await on.block({ reason, fix, cause: "work", stage: "rebase" });
    await on.finish("blocked", reason);
    return null;
  }
  if (aheadNow() === "built" && !stacked && !since) await aheadPhase(outbox.expected() ? "landed" : "dropped", outbox.expected() ? "rebase" : null);
  // A refusal sticks for this stage. End before setup or any paid pass, without recording an update on GitHub.
  const takeRebase = async (up) => {
    const { updated } = await on.pushUpdate(outbox, up);
    if (!updated) {
      const decision = decideExit(pushFields(outbox));
      await on.block({ ...decision, stage: "rebase" });
      await on.finish(decision.exit, decision.reason);
      return false;
    }
    if (outbox.merged) log(`${defaultBranch} changed ${outbox.merged.paths.join(", ")} after the rebase: Pendulum merged ${defaultBranch}@${outbox.merged.default.slice(0, 7)} into ${branch} before pushing`);
    if (since && !updated.took) await aheadPhase("landed", updated.how);
    return !scripts.behind || scripts.recheck();
  };
  return { rebase, regenerateAt, regeneration, prComments, sentBack, protectedConflict, since, takeRebase };
}

export async function workSendBack(job, st, { defaultBranch, branch, outbox, botWho, continued, openPr, planned, rebase, sentBack, protectedConflict, since, takeRebase }, on) {
  // A plan made again needs the harness: no rebase-only stage for it. A continued pause was no send-back: it goes on.
  if (openPr && sentBack && planned.state !== "replan" && !continued) {
    const behind = await outbox.behind();
    if (await outbox.updateOwed()) {
      rebase.mode = true;
      rebasing = true;
      if (job.local) on.recordSourceAttempt(join(job.usageDir, ".."), job.usageDir, {});
      const up = await outbox.update(botWho, { mergeOnly: rebase.scripts.behind });
      rebase.rebasedTo = up.sha;
      rebase.conflict = !rebase.rebasedTo;
      // A refused update is no clean rebase on the stage card either.
      if (rebase.rebasedTo && !(await takeRebase(up))) return null;
      st.rebaseStage = { conflict: rebase.conflict };
      // Its card is a Rebase's from its next write on; posted at the stage's start (#1072), it named no kind before.
      st.progress.rebaseStage();
      // Built ahead: this rebase is the move onto the default branch, counted apart from a send-back's (finish-card.mjs).
      st.rebaseStage.restack = !!since;
      log(`rebase mode: ${behind} commit(s) behind ${defaultBranch}; ${rebase.conflict ? `Pendulum's merge conflicts in ${conflictFiles(draftFiles(up.draft))}, ${up.draft.conflicts.length ? "the harness resolves them" : "lockfiles Pendulum regenerates"}` : `${up.how === "rebase" ? "rebased" : "merged"} cleanly to ${rebase.rebasedTo.slice(0, 7)} in Pendulum's mirror, no harness run${outbox.took ? `; not pushed: ${branch} moved to ${outbox.took.to.slice(0, 7)}, a push Pendulum did not make, which the stage goes on from, and a later stage updates it` : ""}`}`);
      if (rebase.conflict && (await protectedConflict(up.draft))) return null;
      if (rebase.conflict) {
        rebase.draft = up.draft;
        await recordConflict(job, openPr.number, rebase, defaultBranch, up.draft, on.recordOnPr);
      }
    }
  }
  // The mirror has said: a stage that is no send-back's rebase is a Work stage from its next write (#1072).
  if (!rebase.mode) st.progress.kindPending(false);
  return true;
}

export async function workResume({ inputs, local, usageDir }, st, { defaultBranch, branch, childBase, outbox, resumed, botWho, entry, continued, rebase, protectedConflict, takeRebase }, on) {
  const recovered = await restoreWorkSource(entry?.source, rebase.mode, async (head) => {
    const moved = await outbox.putOnFromMirror("qualification-source", head);
    if (moved.code !== 0) throw commandFailed("the checkpointed source could not be restored", { code: moved.code, stderr: moved.error, mounts: moved.mounts });
    if (moved.warning) log(moved.warning);
    log(`restored committed source ${head} from the interrupted work pass; validation must run again`);
  });
  if (entry?.source && rebase.mode) log(`kept interrupted source ${entry.source.head} privately while the dispatcher rebases the published branch`);
  // #1206: a work pass on a branch the default branch has moved past starts on it brought up to date by Pendulum
  // (outbox.mjs update, pushed), never by the agent, which runs no git history command. A conflict gets Pendulum's
  // draft merge and a conflict pass before the work pass (#1321, `firstDraft`); one in a protected or read-only path, or
  // one no edit of a text file resolves, is a person's (protectedConflict). A paused or restored
  // checkout with work to push keeps it. validatePushed takes any update still owed after the push.
  const kept = continued || recovered;
  if (!rebase.mode && resumed && (kept ? rebase.scripts.behind : await outbox.updateOwed())) {
    const up = kept ? await conflictUpdate(outbox, { beforePass: true }) : await outbox.update(botWho, { mergeOnly: rebase.scripts.behind });
    if (up?.sha) {
      if (!(await takeRebase(up))) return null;
      if (!outbox.took) log(`${branch} updated with ${defaultBranch} to ${outbox.head.slice(0, 7)} (${up.how}) before the pass`);
    } else if (up?.draft) {
      if (await protectedConflict(up.draft)) return null;
      rebase.firstDraft = up.draft;
      // No work source while the draft, with its markers, is checked out (continue.mjs), as for a send-back's.
      if (local) on.recordSourceAttempt(join(usageDir, ".."), usageDir, {});
      log(`${branch} conflicts with ${defaultBranch} in ${conflictFiles(draftFiles(up.draft))}: Pendulum's merge goes to ${up.draft.conflicts.length ? "a conflict pass" : "its lockfile regeneration"} before the work pass`);
    }
  }
  const written = await on.installPlugin(st.checkout, PLUGIN_ROOT, { harness: inputs.harness, models: { subagent: inputs.subagentModel, subagentEffort: inputs.subagentEffort, reviewer: inputs.reviewerModel }, env: childBase });
  log(`plugin written into the checkout: ${written.length} path(s), git-excluded`);
  await on.holdIfStopped();
  return { recovered };
}

export async function workSetup({ repo, issue, token, inputs, tmp, deadlineAt }, st, { childBase, outbox, rebase }, on) {
  // 4. setup and the lockfile's install (checkout.mjs installCommand): the model secrets never reach these.
  // A local Objective's first stage on a machine: a fresh clone and a cold install, reported apart from the run's own
  // setup so the bench does not count a one-time cost against every run (bench/lib/phases.mjs: firstSetup).
  const firstMs = Number(process.env.PENDULUM_LOCAL_FIRST_SETUP_MS);
  const first = Number.isFinite(firstMs) && firstMs >= 0;
  // Pendulum's own resume of a Block (reconcile.mjs ownResume) is said on the stage's card, by its record's cause.
  const resumedBy = rebase.mode ? null : (exitsOf(await on.listComments(repo, issue, token).catch(() => []), issue).records ?? []).at(-1);
  if (resumedBy?.kind === "resumed" && resumeReason(resumedBy.cause)) await st.progress(resumeReason(resumedBy.cause), { step: "setup", resumeCause: resumedBy.cause });
  if (first) await st.progress(`first-time setup: cloned in ${Math.round(firstMs / 1000)} s`, { step: "setup", first: true, start: Date.now() - firstMs, end: Date.now() });
  if (!inputs.setup) return { first };
  const setup = async () => {
    log(`setup: ${inputs.setup}`);
    const setupStep = { step: "setup", span: true };
    await st.progress("setup", setupStep);
    // On Actions setup may need sudo: it runs as the runner on a clean tree of the default branch, never on branch code.
    // One that fails while this machine's network is down runs once more after it is back (checkout.mjs runSetup).
    const tree = st.access.agent ? await outbox.defaultTree() : st.checkout;
    const s = await on.runSetup({ tree, command: inputs.setup, env: st.access.agent ? { ...childBase, TMPDIR: tmp.pendulum } : childBase, asRunner: !!st.access.agent, deadlineAt, head: "setup failed:" });
    if (!s.ok) {
      const reason = s.reason;
      await on.block({ reason, cause: "setup", commands: commandsDigest(inputs), stage: "setup" });
      await on.finish("blocked", reason);
      return null;
    }
    setupStep.end = Date.now();
    const wrote = on.runnerFileEnv(childBase); // PATH and env the setup wrote for the steps after it
    Object.assign(childBase, wrote);
    on.allowAgentEnv(Object.keys(wrote));
    return true;
  };
  // A local setup needs the branch's own files. A draft or a kept checkout may still lack them.
  if (!st.access.agent && rebase.scripts?.setup) return { first, afterMerge: setup };
  return await setup() ? { first } : null;
}

export async function workInstall({ inputs, tmp, deadlineAt, pendulumTree }, st, { stacked, defaultBranch, childBase, outbox, resumed, entry, continued, rebaseDraft, firstDraft, first, afterMerge }, on) {
  // Which install runs is read from Pendulum's own checkout when the agent has a clone of its own.
  const installTree = st.access.agent ? pendulumTree : st.checkout;
  const install = installCommand(installTree, inputs.install);
  // What a scratch tree of the checkout gets (checkout.mjs scratchRun: a hand-over's validation, a run on the default
  // branch's head): the stage's install and, in local mode, one verified copy of the Git LFS objects it needs, in the
  // stage's private temp directory, which srt opens to no write (on a runner the agent uid could not read it there).
  // `continued`: a kept checkout, whose install a repair before validation may find mid-change (checkout.mjs installIntact).
  // `follow`: what a hand-over that changes the workflow file's setup, install or commands runs with instead (#1369).
  const scratch = { install, tools: installTools(installTree, inputs.install), media: backend().name === "local" ? openScratchMedia(join(tmp.pendulum, "scratch-media")) : null, continued: !!continued, follow: handoverFollow(inputs, { installTree, local: backend().name === "local" }) };
  // A continued stage's install that failed on its kept checkout: the pass is told, and finishes it (continue.mjs installEnd).
  let installNote = "";
  // The install failed on the branch's own tree with Pendulum's merge waiting for its conflict pass (installEnd `later`,
  // #1499): it runs again on the resolved merge (installOnMerge), before anything that runs on that merge's install.
  let deferredInstall = !!afterMerge;
  if (install && !afterMerge) {
    log(`install: ${install}`);
    const installStep = { step: "setup", first, span: true };
    await st.progress(first ? "install (first time on this machine)" : "install", installStep);
    const i = await on.installDeps(st.checkout, install, { env: childBase, timeoutMs: remainingMs(deadlineAt), tools: installTools(installTree, inputs.install) });
    endInstall(installStep, install, i, st.progress);
    // What this install fetched, for the work job's cache to save (agent.mjs keepStore): before any harness runs, and only
    // from a clean fetch of the default branch's lockfiles (seed.mjs cleanFetch), since every later job restores it.
    // An install that wrote no store (its managers' caches named elsewhere) is said, so a cache that never saves is explained.
    const fetched = cleanFetch({ stacked, resumed, continued: !!continued, restored: !!entry?.source, ok: i.ok, choice: installChoice(installTree, inputs.install) });
    // `store_kept` gates the work job's save: a job that kept nothing saves nothing, so a store restore-keys fell back to is
    // never saved under this lockfile's key.
    if (fetched && st.access.agent) await on.keepStore(st.access.agent).then((kept) => (kept ? setOutput("store_kept", "true") : log("install: no download store kept for the cache (none in the agent's home, or no runner temp directory)")), (e) => log(`install: the download store was not kept for the cache (${String(e?.message || e).slice(0, 160)})`));
    else if (i.ok && st.access.agent) log("install: the download store is not kept for the cache: not a fetch-only install of the default branch's lockfiles on a fresh branch");
    // With Pendulum's merge of the default branch waiting for its conflict pass, this install ran on the branch's own
    // tree: one that failed runs again on the resolved merge (installOnMerge, #1499), which may hold the default branch's fix.
    const ended = installEnd(i, { continued: !!continued, command: install, merging: !!(rebaseDraft || firstDraft) });
    deferredInstall = !!ended.later;
    if (ended.later) log(`${i.reason}; it runs again on Pendulum's merge of ${defaultBranch} once its conflicts are resolved`);
    if (ended.block) {
      const reason = ended.block;
      await on.block({ reason, cause: "setup", commands: commandsDigest(inputs), stage: "install" });
      await on.finish("blocked", reason);
      return null;
    }
    // A local Objective's first install on this machine, before any harness ran on its caches, when it only fetched on a
    // branch made from the default branch: what it fetched joins the machine's seed store (seed.mjs seedable). A failure
    // to add it costs later Objectives a download, not this stage.
    const seed = seedable({ stacked, first, setup: !!inputs.setup, resumed, continued: !!continued, restored: !!entry?.source, ok: i.ok, choice: installChoice(installTree, inputs.install) }) ? seedOf(process.env.PENDULUM_LOCAL_SEED) : null;
    if (seed) {
      try {
        await on.keepSeed(seed.seed, seed.caches, lockfilesDigest(installTree));
      } catch (e) {
        log(`seed store: ${String(e?.message || e).slice(0, 160)}`);
      }
    }
    if (ended.note) {
      log(`${i.reason}; the continued pass finishes its dependency change on the kept checkout`);
      await st.progress("install failed on the kept checkout; the continued pass finishes it", { step: "setup", installFailed: true });
      installNote = ended.note;
    }
  }

  // A conflict pass runs on Pendulum's draft merge (a send-back's, or one before a resumed work pass): the checkout goes on
  // it now, after setup and the install.
  if (rebaseDraft || firstDraft) await checkoutDraft(outbox, defaultBranch, rebaseDraft || firstDraft);
  return { installTree, install, scratch, installNote, deferredInstall };
}

/** The work stage still owns the checkout. A declined update leaves the PR to the dispatcher. */
export async function workConflict(job, st, { outbox, defaultBranch, stacked, rebase, protectedConflict, takeRebase }, on, draft) {
  const required = rebase.scripts.behind;
  if (!required && (stacked || !st.pr)) return null;
  const stop = (harness) => required ? { mergeStopped: true, harness } : null;
  const before = on.stopped();
  if (before) return stop(before);
  const up = await conflictUpdate(outbox, { draft, last: rebase.base, required });
  if (!up || up.current || up.skipped) return up;
  if (up.refused) return { mergeStopped: true, unresolved: up.refused };
  const after = on.stopped();
  if (after) return stop(after);
  if (st.rebaseStage) st.rebaseStage.conflict = true;
  const beforeDraft = () => {
    if (job.local && job.inputs.harness === "codex") on.recordSourceAttempt(join(job.usageDir, ".."), job.usageDir, {});
  };
  return mergeUpdate(job, st.pr?.number, { outbox, defaultBranch, rebase, protectedConflict, takeRebase }, { ...on, beforeDraft }, up);
}

/** A kept checkout can take its update once the pass has pushed. That push may itself supply the script. */
export async function validatePushed(scripts, args, rounds, installOnMerge) {
  const setupOwed = scripts.setup;
  if (scripts.behind && !(await scripts.recheck())) return { finished: true };
  if (setupOwed && !scripts.behind && !(await installOnMerge())) return { finished: true };
  if (scripts.behind) {
    const update = await args.onConflict();
    if (!update.resolved) return { green: false, passes: 0, usage: [], ...update };
  }
  return workValidation(args, rounds);
}

export function workResolution(rebase, outbox, head) {
  if (!rebase.mode || !rebase.onto || outbox.taken.length || head !== outbox.expected()) return null;
  return { from: rebase.start, to: head };
}

/** The stage's hand-over: its checker, and what posts it at the end. Merge and install Blocks can apply the exit themselves, even before the first work pass. */
function openWorkHandover({ repo, issue, token }, st, { io, outbox, branch, defaultBranch }) {
  const handover = handoverChecker(io.handover, outbox, io.handoverKept, io.handoverBuilt, handoverCarrier(repo, issue, token), referenceReader(repo, token));
  const splitOnPr = () => !String(st.pr?.body || "").includes(prFooter(issue, false));
  const prepareHandover = (end, splitPart) => finishHandover(repo, { checker: handover, issue, branch, base: defaultBranch, splitPart, end: { ...end, failed: end.failed || st.publishRefused } });
  st.postHandover = async (pending) => {
    st.postHandover = null;
    pending ??= await prepareHandover({ validation: st.validation ?? { mergeStopped: true } }, splitOnPr());
    await drive(workExitSteps(st, pending), handoverStep(repo, token));
  };
  return { handover, splitOnPr, prepareHandover };
}

export function mergeInstallers({ inputs, deadlineAt }, st, { install, installTree, childBase, afterMerge }, on) {
  let installed;
  const run = async () => {
    if (afterMerge && !(await afterMerge())) return { finished: true };
    afterMerge = null;
    if (!install) return {};
    const step = { step: "setup", span: true };
    await st.progress("install on Pendulum's merge", step);
    const i = await on.installDeps(st.checkout, install, { env: childBase, timeoutMs: remainingMs(deadlineAt), tools: installTools(installTree, inputs.install) });
    endInstall(step, install, i, st.progress);
    return installEnd(i, { continued: false, command: install });
  };
  const mergeInstall = () => (installed ??= run());
  const installOnMerge = async () => {
    const ended = await mergeInstall();
    if (ended.finished) return false;
    if (!ended.block) return true;
    await on.block({ reason: ended.block, cause: "setup", commands: commandsDigest(inputs), stage: "install" });
    await on.finish("blocked", ended.block);
    return false;
  };
  return { mergeInstall, installOnMerge, blockedOnMerge: async () => !!installed && !(await installOnMerge()), reset: () => { installed = null; } };
}

function workChecks({ inputs, repo, issue, token }, st, { branch, outbox, regenerateAt }) {
  if (!st.pr) return {};
  const dispatch = (setting, kind) => crossOsChecks({ setting, kind, repo, issue, prNumber: st.pr.number, branch, token: token.token, actionsToken: inputs.githubToken || token.token, stall: inputs.stall });
  // A clean rebase needs no cross-OS legs until a conflict changes its tree.
  const { setting, problem } = crossOs(inputs);
  const cross = setting || problem ? { skip: () => st.rebaseStage?.conflict === false, problem, checks: setting ? dispatch(setting) : null } : null;
  const pathSet = pathChecks(inputs);
  const paths = pathSet.checks.length || pathSet.problem
    ? openPathChecks({ setting: pathSet, touched: () => outbox.touched(regenerateAt()), attributes: (list) => outbox.attributes(list, CHECK_ATTR, regenerateAt()), dispatch: ({ workflow, checks, kind }) => dispatch({ workflow, checks }, kind) })
    : null;
  return { cross, paths };
}

/** The short continuation belongs only to a session the harness actually resumes. */
export function workAttempt({ attempt, session, restored, rebaseConflict, resumedPrompt, conflictPrompt, workPrompt, brief }) {
  const resume = (attempt > 1 || restored?.id) && session.canResume ? session.id : null;
  const freshPrompt = rebaseConflict ? conflictPrompt : brief ? `${workPrompt}\n\n${brief}` : workPrompt;
  const prompt = !resume ? freshPrompt : attempt === 1 ? resumedPrompt : rebaseConflict ? conflictPrompt : "Your previous process died. Continue the Objective from where the branch and $PENDULUM_OUT/plan.md stand; do not redo finished items.";
  return { resume, prompt, freshPrompt, full: !resume };
}

async function main() {
  const jobStartMs = Date.now();
  // Pendulum's own temp directory, 700 and out of the agent's reach; the harness and its commands keep the stage's TMPDIR.
  const tmp = privateTmp();
  const args = parseArgs(process.argv.slice(2));
  // On an account (#267) its credential is the step's own input alone, never a job-level variable (accounts.mjs routeInputs).
  const inputs = routeInputs(resolveInputs({ args }));
  if (!inputs.repo) throw new Error("--repo OWNER/NAME (or GITHUB_REPOSITORY) is required");
  if (!inputs.issue) throw new Error("--issue N is required");
  const set = await stageSetup(inputs, args, jobStartMs);
  const { repo, sealKey, deadlineAt, local, reads, protectedList } = set;
  // What the stage's end reads, whichever path ends it (its finish, a stop, a cancelled job): every variable the stage sets as it goes.
  const st = { checkout: set.checkout, pr: null, passes: 0 };
  const issue = inputs.issue;
  const usageDir = resolve(args.usage_dir || process.env.PENDULUM_USAGE_DIR || join(st.checkout, "..", `pendulum-usage-${issue}`));
  mkdirSync(usageDir, { recursive: true });
  const eventsFile = join(usageDir, "events.jsonl");
  const records = [];
  st.credentialBasis = "none";
  // What the stage's dollars are (usage.mjs BILLING), from its credential (credentialEnv): null until one is read.
  st.credentialBilling = null;
  st.cred = { env: {} };
  // The early decision calls' own credential read (readyDecisionEnv), masked like `cred` in everything the stage saves.
  st.decisionCred = {};
  // The credential of a project's reader on another harness than the work's (its compare): masked as the stage's own.
  st.readerCred = {};
  // The worker secrets' values (lib/worker-secrets.mjs), masked in the uploaded stream like every other secret.
  st.shellSecretValues = [];
  // The gateway relay for an opted-in Vercel AI Gateway or OpenRouter key (lib/worker-relay.mjs), closed and booked when the stage ends.
  st.relay = null;
  // The stage's listener for the agent's requests (stage-requests.mjs), stopped when the stage ends; its routes for Git
  // LFS files (lfs-request.mjs, its records kept) and CI results (ci-request.mjs), each null when not open.
  st.requests = null;
  st.lfsAsked = null;
  st.ciAsked = null;
  // The stage's progress comment (its key names the usage record), set once the App's token is read.
  st.progress = null;
  st.reentry = null;
  // What this stage runs again after a Block (#517): the Blocked notice it is the first stage after, read at its start
  // (objective-cap.mjs rerunAfter), and whether the Objective's PR existed then. Its record (usage.mjs rerunRead) names
  // the worker's prompt as run again when it ran in a fresh session over that PR; resumed or continued, nothing is.
  st.afterBlock = null;
  st.prBefore = false;
  const rerunRecord = () => (st.afterBlock ? { afterBlock: st.afterBlock, repeated: st.prBefore && !st.reentry?.resumed && !st.reentry?.continued ? ["work"] : [] } : null);
  // The harness and model labels this Objective runs on (objective-trust.mjs choiceGate), recorded with its usage.
  st.chosenLabels = [];
  st.access = undefined;
  // Every secret the stage holds, masked in what it uploads.
  const heldSecrets = () => [...Object.values(st.cred.env), ...Object.values(st.decisionCred), ...Object.values(st.readerCred), ...st.shellSecretValues, ...(st.access?.keeper.issued ?? []), inputs.githubToken, inputs.appPrivateKey];
  // A cancelled job (the runner's stop signal) still leaves the stage's own usage record (session.mjs onCancel).
  onCancel((sig) =>
    cancelledEnd(sig, {
      usageDir,
      mask: [eventsFile, join(usageDir, CALL_LOG)],
      secrets: heldSecrets(),
      fields: () => cancelFields({ progress: st.progress, inputs, ran: ranWith(inputs, st.chosenLabels, process.env.PENDULUM_STAGE_ACCOUNT, "work"), passes: st.passes, credentialBasis: st.credentialBasis, billing: st.credentialBilling, reentry: st.reentry, rerun: rerunRecord(), relay: st.relay }),
      sessionOf: (recs) => ({ harness: inputs.harness, sessionId: recs.map((r) => r?.sessionId).filter(Boolean).at(-1) ?? null, also: stageThreads(recs), checkout: st.checkout }),
    }),
  );

  // The App token: every write goes through it. The keeper re-mints it during the
  // job (an installation token lives an hour; a job may run six) and the children
  // read it from a file, so a six-hour harness session never holds a stale token.
  // The write token in memory; on Actions the agent uid, its read-only token and its own clone (session.mjs openAccess).
  const pendulumTree = st.checkout;
  try {
    st.access = await openAccess({ inputs, repo, args, given: pendulumTree });
  } catch (e) {
    // Its token's mint could not reach GitHub (lib/app-token.mjs): the outage's end, before any other.
    if (!unreachable(e)) throw e;
    await earlyOutageEnd(e, { local, usageDir, harness: inputs.harness, model: inputs.model, deadlineAt });
    return;
  }
  const { keeper } = st.access;
  st.checkout = st.access.checkout;
  // notice: local mode's App, for the notices that @mention a person (session.mjs applyExit).
  const token = { token: keeper.getter, notice: st.access.notice, cache: reads };
  async function applyWork(fields) {
    await settleExit();
    await st.postHandover?.();
    const exit = workExit({ issue, pr: st.pr, inputs }, handoverExit(st, fields));
    // The stage writes the Objective's card after its exit line (finish), so the card reads its final spend line.
    const result = await applyExitNow(repo, { ...exit, card: false, rebase: rebasing }, token);
    lastApplied = appliedExit(exit, result);
    return result;
  }
  const gateExit = (_repo, fields) => applyWork(fields);
  const writersKnown = await primeWriters(repo, token, { maintainers: inputs.maintainers });
  const app = keeper.app;
  const job = Object.freeze({ inputs, repo, issue, token, deadlineAt, args, local, keeper, app, pendulumTree, records, tmp, protectedList, usageDir });
  st.progress = progressReporter(repo, issue, token, { stage: "work", harness: inputs.harness, model: inputs.model });
  set.watch(st.progress);
  st.progress.commits(st.checkout);

  // While the work pass runs on the local route (not a send-back's): the pause's record a usage limit leaves for the next
  // work stage to continue (lib/continue.mjs), read as the stage ends on it.
  st.pauseNow = null;
  // The stage's hand-off ($PENDULUM_IN and $PENDULUM_OUT), once opened: its exit record's last write starts the stage's
  // idle time (#686).
  st.handoff = null;
  // The watch on the issue for a person's stop (stop.mjs), from the moment the stage has checked the issue.
  st.watch = null;
  // A send-back's rebase stage ({conflict}): its end writes the rebase line and this Objective's rebases so far (#277).
  st.rebaseStage = null;
  // Automatic account choice on GitHub Actions and the cloud sandbox (lib/route-holds.mjs routeLimits, #268): a usage
  // limit holds this stage's account in Pendulum's records on GitHub, and the Objective goes on on a free one.
  st.limits = null;
  // The Objective's lease this stage holds once it began (act.mjs beginStage), and its renewals' stop.
  st.leased = null;
  st.stopLease = async () => {};
  // A stage on another route than the Objective's (act.mjs startVerdict `quiet`): its end writes nothing on the issue.
  st.quiet = false;
  // The stage's sandbox check (faults.mjs openSandboxCheck), once its decision calls' stage is known: a stage that ends before
  // then has no decider for its faults, and records any failed command's fault as unjudged.
  st.sandboxCheck = null;
  // The stage's end is written once: by this finish, or by the stop's (stopNow), whichever claims it first.
  const finish = async (exit, reason, outage = null, usageLimit = null, wait = null, delivers = null, whole = false) => {
    st.watch?.stop();
    if (!claimExit()) return parked();
    return finishNow(exit, handoverExit(st, { reason }).reason, outage, usageLimit, wait, delivers, whole);
  };
  const ends = { finish, block: applyWork, gateExit };
  const pauseRead = async () => (local && st.pauseNow ? st.pauseNow().catch((x) => log(`the pause's record could not be read, so the next stage starts fresh: ${String(x?.message || x).slice(0, 160)}`) ?? null) : null);
  const finishNow = async (exit, reason, outage = null, usageLimit = null, wait = null, delivers = null, whole = false) => {
    keeper.stop();
    // Only the lease holder edits the shared progress card, through its final spend write.
    st.quiet ||= !st.leased;
    // Its loop's pause for the machine's memory: the work pass's record goes with it, as with a usage limit's, for the next work stage.
    const memory = wait?.event === MEMORY_PAUSE ? { ...stagePause(), continue: await pauseRead() } : null;
    // Totals once the relay has closed: every call in flight is priced by then.
    await closeWorkerRelay(st.relay);
    st.requests?.stop();
    const workerKey = st.relay ? st.relay.totals() : null;
    // The raw harness stream is uploaded for 90 days: every secret this job held is masked in it first.
    const masked = maskMarked(usageDir, "events.jsonl", [...Object.values(st.cred.env), ...Object.values(st.decisionCred), ...Object.values(st.readerCred), ...st.shellSecretValues, ...keeper.issued, inputs.githubToken, inputs.appPrivateKey]);
    if (masked) log(`masked ${masked} secret occurrence(s) in events.jsonl`);
    // The gateway relay's call log (uploaded with the usage directory) carries text the caller chose: masked the same way.
    const maskedLog = maskMarked(usageDir, CALL_LOG, [...Object.values(st.cred.env), ...Object.values(st.decisionCred), ...Object.values(st.readerCred), ...st.shellSecretValues, ...keeper.issued, inputs.githubToken, inputs.appPrivateKey]);
    if (maskedLog) log(`masked ${maskedLog} secret occurrence(s) in ${CALL_LOG}`);
    let usage;
    try {
      // The stage's sessions, saved and masked first: its faults are read from them with its harness stream.
      const session = await (agentUser() ? saveAgentTranscript : saveTranscript)({ harness: inputs.harness, sessionId: records.map((r) => r?.sessionId).filter(Boolean).at(-1) ?? null, also: stageThreads(records), usageDir, checkout: st.checkout, secrets: [...Object.values(st.cred.env), ...Object.values(st.decisionCred), ...Object.values(st.readerCred), ...st.shellSecretValues, ...keeper.issued, inputs.githubToken, inputs.appPrivateKey] });
      // The stage's faults (#1110, faults.mjs), its one decision call asked before the decision calls' prices settle, so
      // it is in this record; none once the stage is stopped, whose end is bounded (stop.mjs STOP_EXIT_MS).
      const faults = await stageFaults({ streams: stageStreams(eventsFile, usageDir, session), check: st.sandboxCheck, outage: !!outage, stopped: !!stageStopped(), signal: stageStopSignal(), reds: stageReds(), seen: stageFaultKinds(), issue, repo }).catch((e) => {
        log(`faults: ${String(e?.message || e).slice(0, 120)}`);
        return null;
      });
      // The gateway decision calls' prices still settling are awaited (bounded) before the usage is written, and a
      // decision call asked outside the stage's decider (the edit check when the harness's credential could not be read) is written now.
      await settleDecisionCosts();
      await flushDecisionSpend(repo, token, { role: "worker" });
      // The stage's wall time in parts (#686), from its harness stream, read once the stream is masked.
      let events = "";
      try {
        events = readFileSync(eventsFile, "utf8");
      } catch {
        // No harness pass wrote a stream: no time record.
      }
      const exitAt = st.handoff ? await st.handoff.exitWritten().catch(() => null) : null;
      let time = null;
      try {
        time = stageTime(events, { harness: inputs.harness, exitAt, checkout: st.checkout, home: homedir() });
      } catch (e) {
        // A stream it cannot split leaves the stage with no time record, never without its usage record.
        log(`stage time: ${String(e?.message || e).slice(0, 120)}`);
      }
      usage = writeUsage(usageDir, { time, lfsRequests: st.lfsAsked?.records() ?? [], progressRun: st.progress.runId, ran: ranWith(inputs, st.chosenLabels, process.env.PENDULUM_STAGE_ACCOUNT, "work"), spendInProgress: spendInProgress(), harness: inputs.harness, model: inputs.model, records, passes: st.passes, exit, reason, outage, usageLimit, memory, credentialBasis: st.credentialBasis, billing: st.credentialBilling, reentry: st.reentry, rerun: rerunRecord(), workerKey, harnessVersion: harnessVersion(inputs.harness), session, faults });
    } finally {
      // Only now, and whatever happened: the transcript's archive above is made in Pendulum's temp directory (its TMPDIR).
      dropOwned(tmp.pendulum);
    }
    log(`exit: ${exit}${reason ? ` (${reason})` : ""}; usd ${usdText(usage)}; basis ${usage.basis}`);
    st.progress.models(usage.ran);
    // Blocked on its account's usage limit with no reset reported: automatic account choice passes the account over a while.
    if (st.limits && exit === "blocked" && usage.limitRefused) await st.limits.spent(usage.limitRefused).catch((e) => log(`the account's guess could not be written (${String(e?.message || e).slice(0, 120)})`));
    // The provider's quota reading for the account, kept on the holds issue for automatic account choice (#391).
    if (st.limits && (usage.quota || servedSilent(usage))) await st.limits.reading(usage.quota ?? { harness: inputs.harness, silent: true }, { warmUntil: usage.cacheWarmUntil ?? null }).catch((e) => log(`the account's quota reading could not be written (${String(e?.message || e).slice(0, 120)})`));
    // Every stage, on every route, writes its spend line: what daily_usd, the finish card and max_objective_usd count.
    // Every stage records one, $0 when no harness ran (logic.mjs stageSpendLine), with its per-pass ledger line beside it.
    if (spendInProgress() && !st.quiet) {
      const line = stageSpendLine(usage);
      st.progress.spend(line.usd, line.parts, line.ledger, usage.faults ? faultsMarker(usage.faults) : null);
    }
    // A rebase's dollars on every route, with the spend line's bound marks: 0 when no harness pass ran, else its passes'
    // (a conflict pass, fix passes).
    let rebaseText = "";
    if (st.rebaseStage) {
      const cost = rebaseCost(usage, { records });
      // The earlier rebases are read from the issue, but not through an outage this stage is ending on; unread, the
      // line names this rebase alone. The rebase line is set before that read, so a stop's write carries it.
      const read = outage ? null : () => listComments(repo, issue, token);
      const passesRan = records.filter((r) => r && !r.noRun && !r.decision).length;
      rebaseText = `; ${await rebaseExitLine(st.progress, issue, { cost, conflict: st.rebaseStage.conflict, restack: st.rebaseStage.restack, passes: passesRan }, read)}`;
    }
    // `whole`: the Question whether a project is done, open again after a comment that decides nothing (answerGuard).
    const lastStep = endStep({ issue, exit, reason, whole, applied: lastApplied, resetAt: usageLimit?.reset ?? null, rebase: rebaseText.replace(/^; /, "") || null, event: wait?.event ?? null });
    if (!st.quiet) await st.progress(`exit: ${exit}${reason ? ` (${reason})` : ""}; usd ${usdText(usage)}${copilotCount(usage)}${costByPhase(records)}${rebaseText}`, lastStep);
    // Every progress write asked so far lands before the stage records its end (progress writes do not hold the stage, #911).
    await st.progress.settled?.();
    // A Blocked or Question end's finish card, upserted in place (session.mjs stateCard: bounded, never on an outage).
    if ((exit === "blocked" || exit === "question") && lastApplied?.exit === exit && !outage) await stateCard(repo, issue, { exit, reason, form: lastStep.form ?? null, next: lastStep.next ?? null, whole: lastStep.whole === true, cause: lastApplied.cause ?? null }, token);
    // The stage's last write is done: a request still waiting for the network (a background one) ends now, not at its limit.
    stopWaiting();
    // The stage's end as a fact (reconcile.mjs): an exit applyExit did not write (a wait, a pause, a stop) is recorded
    // here, the state drawn from it, and the lease released once the record reads back (act.mjs endLease); an exit with
    // no record (an outage's) leaves the lease to expire into the lost-stage rule. A stage that never began holds
    // nothing and records nothing.
    if (st.leased) {
      await st.stopLease();
      if (EXIT_KINDS.includes(exit) && lastApplied?.exit !== exit && !outage) {
        await writeExit(repo, issue, { kind: exit, stage: "work", pr: st.pr?.number ?? null, reason, delivers, rebase: rebasing, whole, ...waitFields(exit, { wait, usageLimit }) }, token).catch((e) => log(`exit record: ${String(e?.message || e).slice(0, 120)}`));
        await settleState(repo, issue, token, { label: inputs.objectiveLabel, holder: st.leased.holder, maxParts: inputs.maxParts }, { note: log }).catch((e) => log(`state: ${String(e?.message || e).slice(0, 120)}`));
      }
      await endLease(repo, issue, st.leased, token, { exit: EXIT_KINDS.includes(exit) ? { kind: exit, stage: "work" } : null });
    }
    setOutput("exit", exit);
    setOutput("reason", reason || "");
    setOutput("pr", st.pr ? String(st.pr.number) : "");
    setOutput("usd", usage.usd === null ? "" : String(usage.usd));
    // The runs of unknown cost beside it (usage.mjs UNKNOWN_WHY), never in `usd`.
    setOutput("usd_unknown", String(unknownRuns(usage)));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import("node:fs");
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Pendulum #${issue}: ${exit}\n\n${redactSecrets(reason || "")}\n\nPR: ${st.pr ? `#${st.pr.number}` : "none"} · USD: ${usdText(usage)} (${usage.basis}) · passes: ${st.passes}\n`);
    }
  };

  // Any uncaught failure from here on still applies an exit: an issue left Running
  // forever holds a max_concurrent slot and never reaches the Blocked column.
  try {
    await run();
  } catch (e) {
    // An interrupted pass can still leave a checked patch for a Block, never a new skip or withdrawal.
    st.validation = { aborted: true };
    if (await stageFailed(e, { st, stage: "work", issue, local, records, deadlineAt, goOn: st.limits?.limit, pause: pauseRead, notify: inputs.notify, block: applyWork, finish })) throw e;
  }

  async function run() {
  // 1. The issue.
  // Read with what beginStage reconciles: its comments, its timeline and its open PR.
  const [issueNow, aheadNotes, startEvents, startPr] = await Promise.all([getIssue(repo, issue, token).then((d) => withBlockers(repo, d, token)), listComments(repo, issue, token), listTimeline(repo, issue, token), findPr(repo, `pendulum/${issue}`, token)]);
  let issueData = issueNow;
  // Its visible times from here on in the zone its body names, if any (lib/clock.mjs); the progress comment's too.
  useObjectiveZone(issueData?.body);
  // This stage's own holder (reconcile.mjs stageHolder), unless its parent handed it one (a local loop's stage): the
  // pass that started it never shares it, so that pass's next tick waits for this stage's lease.
  if (!process.env.PENDULUM_LEASE_HOLDER) setHolder(stageHolder(self().holder, "work", issue));
  // Built ahead (#1729, ahead.mjs): the record on the issue names the head of its blocker's pull request this
  // Objective's branch starts at. While that blocker is open the stage runs on it (`stacked`): it is no stop, and that
  // head stands in for the default branch (outbox.mjs `stack`). Once it has closed, the branch's own commits go onto
  // the default branch before anything else (`landing`, below). A record that cannot be read is none: the blocker stops
  // the stage, as it stops any other.
  // The record is a hint: what the branch is built on is read from its history (`built`, outbox.mjs builtOnOf),
  // whatever a record's phase or the issue's relations say, so a record or relation that is wrong costs a stage's
  // time, never a review or a merge of the blocker's commits. Records whose author cannot be checked are no answer:
  // the stage does nothing (`aheadHeld`).
  const builtOn = aheadOf(aheadNotes, issue, { writersKnown });
  const built = aheadRefs(aheadNotes, issue, { writersKnown });
  const relationsUnread = blockersUnread(issueData);
  const { stack, held } = stackOf(builtOn, { blockers: blockersOn(issueData), unread: relationsUnread });
  const aheadHeld = held || built.unread;
  const stacked = !!stack;
  stageBuiltOn(stacked ? builtOnName(builtOn) : null);
  let aheadNow = builtOn?.phase ?? null;
  const aheadPhase = async (phase, how = null) => {
    if (!builtOn?.commentId || aheadNow === phase) return;
    await writeAhead(repo, issue, { ...builtOn, phase, how }, token, { commentId: builtOn.commentId });
    aheadNow = phase;
  };
  if (!(await workStopped(job, st, { issueData }, { ...ends, takePick, stoppedEnd }))) return;
  const started = await workBegin(job, st, { issueData, aheadNotes, startEvents, startPr, aheadHeld, built }, { ...ends, beginStage, keepLease });
  if (!started) return;
  const { begun, children } = started;
  // The run of stages this one belongs to (reconcile.mjs epochOf: since the last restart or the exit that ended the run
  // before), and the newest restart: read from the issue's comments, the guards a pause's continuation checks.
  const runGuards = async () => {
    const comments = await listComments(repo, issue, token);
    return { restart: restartedAt(comments), running: epochIn(issueData, comments), stack };
  };
  const ready = await workReady(job, { begun, agentError: st.access.agentError }, { ...ends, listTimeline, labelTrust, draftActivationHold, runnerToolsEnd });
  if (!ready) return;
  const { events, mayGo } = ready;

  // From here the stage stops when a person stops its Objective (its label removed, its issue closed): every harness
  // pass ends, its spend is recorded, its PR is left a draft, and the stage exits (session.mjs stopStage).
  // The stopped stage's end when the usual one runs out of time (session.mjs stopStage): written at once, its stream
  // masked first, its usage only if the usual end did not write it, and its live spend in its progress line.
  const endNow = (recs, why) => {
    const secrets = [...Object.values(st.cred.env), ...Object.values(st.decisionCred), ...Object.values(st.readerCred), ...st.shellSecretValues, ...keeper.issued, inputs.githubToken, inputs.appPrivateKey];
    maskMarked(usageDir, "events.jsonl", secrets);
    maskMarked(usageDir, CALL_LOG, secrets);
    if (st.rebaseStage) stoppedRebase(st.progress, st.rebaseStage.conflict, recs, st.rebaseStage.restack);
    if (!existsSync(join(usageDir, "result.json"))) writeUsage(usageDir, { progressRun: st.progress.runId, ran: ranWith(inputs, st.chosenLabels, process.env.PENDULUM_STAGE_ACCOUNT, "work"), spendInProgress: spendInProgress(), harness: inputs.harness, model: inputs.model, records: recs, passes: st.passes, exit: stopExit(), reason: why, memory: stagePause(), credentialBasis: st.credentialBasis, billing: st.credentialBilling, reentry: st.reentry, rerun: rerunRecord(), workerKey: st.relay ? st.relay.totals() : null });
    st.progress.flushNow();
  };
  const stopNow = async (cause) => {
    let took = true;
    try {
      took = await stopStage({ cause, label: inputs.objectiveLabel, repo, issue, records, finish: finishNow, opts: token, endNow });
    } catch (e) {
      log(`the stop's end failed: ${String(e?.message || e).slice(0, 200)}`);
    }
    if (took) process.exit(0);
  };
  onPause(join(usageDir, STAGE_RECORD), (cause) => void stopNow(cause));
  // The issue as the watch and the last checks read it: a restart recorded after this stage began stops it too, its
  // label gone or not (stop.mjs objectiveReader); the records already there are read now, as the stage's own.
  // Read once a minute for the stage's life, the issue and its blockers in one query (github.mjs readWatched).
  // The issue's comments are read once and kept current from the stage's own writes; the watch's reads of the issue
  // say when someone else changed it (github.mjs mirrorComments, #1021).
  mirrorComments(repo, issue);
  const readObjective = objectiveReader({ read: () => readWatched(repo, issue, token), list: () => listComments(repo, issue, token), blockers: (data) => withBlockers(repo, data, token) });
  // With it, under the lease now: the people who vouch for the issue's text, and the Objective's open PR (`prNow`).
  const [, textTrust, prNow] = await Promise.all([readObjective.prime(), trustedIssue(repo, issue, issueData, token), findPr(repo, `pendulum/${issue}`, token).catch(() => null)]);
  st.pr = prNow;
  st.watch = watchObjective({ read: readObjective, label: inputs.objectiveLabel, onStop: (cause) => void stopNow(cause) });
  beforeExit = (commit = false) => confirmRunning({ read: readObjective, label: inputs.objectiveLabel, onStop: (cause) => void stopNow(cause), commit });

  const gates = await workGates(job, st, { issueData, events, mayGo, textTrust, prNow }, { ...ends, authorGate, choiceGate, accountGate });
  if (!gates) return;
  issueData = gates.issueData;
  const { labeledAt, trusted, readerChoice, foundation } = gates;
  if (!(await workCapacity(job, st, { prNow }, { ...ends, jobChecks, stageStart }))) return;
  const plan = await workPlanGate(job, st, { prNow, labeledAt, trusted }, { ...ends, credentialEnv, planGate, findPr, objectiveDecisions, answerGuard });
  if (!plan) return;
  const { decision: planDecision, decisionStage, passCap, planned, planText, decisionsNow } = plan;

  const tree = await workBranch(job, st, { prNow, stack, built, aheadPhase }, { ...ends, checkoutStep, getRepo, gitIdentity, openOutbox, branchSettings, configureGit, listComments });
  if (!tree) return;
  const { defaultBranch, branch, childBase, outbox, base } = tree;
  const checkout = await workCheckout(job, st, { ...tree, runGuards, planText, stacked, builtOn }, { ...ends, enterStage, recordSourceAttempt, prepareClone, interruptedSource, restoreTranscript });
  if (!checkout) return;
  const { sourceGuards, keepWork, entry, continued } = checkout;
  const files = await workLfs(job, st, tree, { ...ends, pinRunnerGit, findPr });
  if (!files) return;
  const { lfs, openPr } = files;
  const update = await workRebase(job, st, { ...tree, openPr, stacked, relationsUnread, aheadNow: () => aheadNow, aheadPhase }, { ...ends, stageRegeneration, listComments, moveRecorder, handoverRebase, pushUpdate });
  if (!update) return;
  const { rebase, regenerateAt, regeneration, prComments, since } = update;
  if (!(await workSendBack(job, st, { ...tree, ...update, continued, openPr, planned }, { recordSourceAttempt, recordOnPr }))) return;
  const resume = await workResume(job, st, { ...tree, ...update, entry, continued }, { ...ends, recordSourceAttempt, installPlugin, holdIfStopped });
  if (!resume) return;
  const { recovered } = resume;
  const { conflict: rebaseConflict, rebasedTo, draft: rebaseDraft, firstDraft } = rebase;
  const setup = await workSetup(job, st, { childBase, outbox, rebase }, { ...ends, listComments, runSetup, runnerFileEnv, allowAgentEnv });
  if (!setup) return;
  const installed = await workInstall(job, st, { ...tree, stacked, entry, continued, rebaseDraft, firstDraft, ...setup }, { ...ends, installDeps, keepStore, keepSeed });
  if (!installed) return;
  const { installTree, install, scratch, installNote } = installed;

  // 5. The prompt, the hand-off and the harness.
  // Codex through the Vercel AI Gateway: one session id for the Objective's run of stages, so its resumes keep their credential.
  const gatewayId = inputs.harness === "codex" && inputs.codexVercelAiGatewayKey ? gatewaySession({ repo: repo.full, issue, since: await runGuards().then((g) => g.running, () => null) }) : null;
  st.cred = await credentialEnv({ harness: inputs.harness, credential: inputs.credential, inputs, session: gatewayId });
  st.credentialBasis = st.cred.basis;
  st.credentialBilling = st.cred.billing;
  st.progress.billing(st.credentialBilling);
  // $PENDULUM_IN and $PENDULUM_OUT: fresh for this stage, so no record from an earlier attempt speaks for this one.
  const io = await openHandoff({ repo, issue, issueData, env: childBase, opts: token, outbox, branch, record: planned.record });
  st.handoff = io;
  // What the agent's sandbox holds no credential for, on its request, read with Pendulum's own token: Git LFS files the
  // repository's .lfsconfig leaves out (#1074, its helper in $PENDULUM_LFS) and CI results on GitHub (#1384, $PENDULUM_CI).
  const lfsRoute = lfs.used && lfs.ok ? lfsRequests({ io, outbox, progress: st.progress, deadlineAt }) : null;
  const ciRoute = ciRequests({ io, repo, branch, base: defaultBranch, token: token.token, actionsToken: inputs.githubToken || token.token, secrets: heldSecrets });
  st.requests = await openStageRequests({ env: childBase, routes: [lfsRoute, ciRoute].filter(Boolean) });
  st.lfsAsked = lfsRoute && st.requests?.has(lfsRoute) ? lfsRoute : null;
  st.ciAsked = st.requests?.has(ciRoute) ? ciRoute : null;
  // The secrets this repository opted in to the worker's shell (lib/worker-secrets.mjs): carried to the harness alone.
  // An opted-in Vercel AI Gateway or OpenRouter key stays in this process behind the relay; the shell gets its token (lib/worker-relay.mjs).
  const opened = await openWorkerRelay({ inputs: { ...inputs, maxUsd: passCap() }, shell: openWorkerSecrets(inputs, { pendulumKey: () => pendulumKeys({ inputs }) }), usageDir });
  st.relay = opened.relay;
  const shellSecrets = opened.shell;
  // The token, the other values, and the key itself (which the shell no longer holds): masked in what the stage saves.
  st.shellSecretValues = [...Object.values(shellSecrets), ...opened.masked];
  if (opened.blocked) {
    await applyWork({ reason: opened.blocked, cause: "setup" });
    await finish("blocked", opened.blocked);
    return;
  }
  const harnessEnv = { ...childBase, ...st.cred.env, ...handed({ ...io.env, PENDULUM_ISSUE: String(issue), PENDULUM_BRANCH: branch }), ...(inputs.compactionWindow ? { PENDULUM_COMPACTION_WINDOW: inputs.compactionWindow } : {}), PENDULUM_PROMPT_CACHE_TTL: inputs.promptCacheTtl, ...packShellSecrets(shellSecrets) };
  // The decision calls' env from here on: the harness's own (decisionStage, above).
  planDecision.env = harnessEnv;
  // The drift advisory (lib/drift.mjs): a line on the progress comment, never an action.
  const drift = openDrift({ inputs, progress: st.progress, stage: decisionStage });
  // The fence check (lib/fence-check.mjs): a fix pass's toolchain change outside its scope goes only on its yes.
  if (outbox) outbox.fenceCheck = openFenceCheck({ inputs, stage: decisionStage });
  // The Git LFS refusal check (lib/lfs.mjs): a refused upload whose status names no cause.
  if (outbox) outbox.lfsCheck = openLfsCheck({ inputs, stage: decisionStage });
  // A rerun after a Question or Blocked exit: the maintainers' answers may be comments on the issue or the open PR.
  const decisions = await objectiveDecisions(repo, { issue, prNumber: openPr?.number ?? null }, token);
  if (decisions.length) log(`${decisions.length} maintainer decision(s) from the issue and PR comments go to the harness`);
  io.set({ decisions, prNumber: openPr?.number ?? null });
  // The plan-time Question (lib/one-repo.mjs): a repository other than this one that the plan needs, unless a maintainer
  // has answered about it since a run asked (Pendulum's own record of the ask, in its progress comments), as the
  // plan-answer check judges the comments since (lib/plan-answer.mjs). A rebase send-back changes no plan.
  // The same check answers the Question about an acceptance entry no stage here can prove (lib/proofs.mjs); an answer
  // found once is recorded with the decision that gave it (planDecidedOf) and never judged again.
  const ownComments = rebase.mode ? [] : await listComments(repo, issue, token).catch(() => []);
  const askedAt = rebase.mode ? {} : planAskedOf(ownComments, { issue, self: await st.progress.self() });
  const planCheck = openPlanAnswerCheck({ inputs, stage: decisionStage });
  const proofEntries = acceptanceEntries(issueData.body);
  const recorded = planDecidedOf(ownComments, { issue, self: await st.progress.self() });
  const answered = await judgedAnswers(askedAt, decisions, { source: repo, label: inputs.objectiveLabel, check: planCheck, entries: proofEntries, decided: recorded });
  if (answered.size) log(`plan-time Question answered since it was asked: ${[...answered.keys()].join(", ")}`);
  // Only what this run judged is recorded: a recorded answer is already on a progress comment.
  await st.progress.planDecided(new Map([...answered].filter(([k, d]) => recorded[k] !== d)));
  // The mid-run stop counts any maintainer decision since the ask: until the harness has re-planned with the answer, its
  // plan.md (a copy of the plan comment, a first draft) may still carry the line, and stopping there would ask again
  // what the owner just answered. The end of the run decides with `answered` alone. With the check off no reply can
  // answer it, so none counts and the Question names that cause (one-repo.mjs planNeeds `off`).
  const replied = repliedRepos(askedAt, decisions, { off: planCheck.off });
  const needsOf = (plan, seen = answered) => (rebase.mode ? {} : planNeedsOf(plan, { source: repo, label: inputs.objectiveLabel, answered: seen, off: planCheck.off }));
  // The other plan-time Question (lib/proofs.mjs, #1107): an acceptance entry whose proof, as plan.json states it, no
  // stage of this repository can run (only after the merge, or a command the plan states the stage cannot run, with what
  // it needs, #1179, or a command the stage runs that reaches a host its sandbox does not allow, #1189; a hand-over
  // proves its entry as the diff does, #1145), unless a maintainer decision answered it. A rebase send-back changes no plan.
  const decided = decidedEntries(answered, proofEntries);
  const facts = proofFacts({ validation: inputs.validation, ciChecks: inputs.ciChecks, withChecks: backend().gate.commandsWithChecks, decided, off: planCheck.off, hosts: backend().hosts(process.env), issue });
  const unprovedOf = (planJson) => (rebase.mode || typeof planJson !== "string" ? [] : unprovable(planProofsIn(planJson), proofEntries, facts));
  const proofsOf = (planJson) => proofQuestion(unprovedOf(planJson), facts);
  // The plan-time Question about a host the plan's Needs-Host lines name that this stage's sandboxes do not allow
  // (lib/plan-hosts.mjs, #1500): its label or setting answers it, so no reply is judged. A rebase send-back changes no plan.
  const hostsOf = (plan) => (rebase.mode ? "" : hostQuestion(plan, { hosts: facts.hosts, route: backend().name === "local" ? "local" : "runner" }).reason || "");
  // A plan whose parts, with those merged, pass max_parts (ledger.mjs partsBlock, #1325) Blocks while the branch holds
  // no commit of its part yet (none ahead of the default branch), stopped as the plan-time Questions are. Once the part is
  // built it delivers, and a later part's cap is reconcile's, as before. Merged parts and ledger are read once.
  const priorLedger = planOf(ownComments, issue)?.ledger ?? null;
  const mergedParts = mergedPartsOf(exitsOf(ownComments, issue).records ?? []).length;
  const partsHeld = (planJson) => (rebase.mode || typeof planJson !== "string" ? null : partsBlock({ ledger: priorLedger, planText: planJson, parts: mergedParts, maxParts: inputs.maxParts }));
  const unbuilt = async () => {
    const r = await outbox.agentGit(["rev-list", "--count", `origin/${defaultBranch}..HEAD`]).catch(() => null);
    return r?.code === 0 && Number(r.stdout.trim()) === 0;
  };
  let partsStopped = null;
  async function projectChildren(vouched) {
    const listed = await restCall(`repos/${repo.full}/issues/${issue}/sub_issues?per_page=100`, { ...token, paginate: true });
    // A number from another repository means nothing here.
    const own = (listed || []).filter((x) => sameRepo(issueRepo(x), repo.full));
    return compareChildren(own, { parent: issue, vouched, comments: (n) => listComments(repo, n, token), own: ownNote });
  }
  const kids = rebase.mode ? { open: 0 } : children;
  const parent = kids.total > 0 && !kids.open;
  const projectLines = parent ? linesLeft({ entries: proofEntries, record: compareIn(aheadNotes, issue, ownNote), children: await projectChildren() }) : [];
  const prompt = buildPrompt({
    templatePath: TASK_CARD_TEMPLATE(PLUGIN_ROOT),
    harness: inputs.harness,
    services: inputs.harness === "claude" && st.access.agent ? agentServicePorts(st.access.agent) : [],
    shellSecrets: Object.keys(shellSecrets),
    issue,
    issueTitle: issueData.title,
    issueBody: issueData.body,
    decisions,
    subIssues: children.total,
    projectLines,
    maxUsd: passCap(),
    maxParts: inputs.maxParts,
    timeoutMinutes: inputs.timeoutMinutes,
    validation: inputs.validation,
    ciChecks: inputs.ciChecks,
    decided,
    budgetCommand: inputs.budgetCommand,
    protectedList,
    // What the setup command runs, so the worker leaves it alone (the push refuses a change to it).
    setupGuard: outbox?.setupFiles ? await outbox.setupFiles().catch(() => null) : null,
    lfsLeftOut: st.lfsAsked ? outbox.lfsLeftOut : null,
    ciOpen: !!st.ciAsked,
  });
  writeOwn(join(usageDir, "task-card.md"), prompt.split("\n---\n")[0]);
  const session = { id: null, canResume: true };
  // Resume policy: under fix-passes, a rebase send-back that conflicts resumes the worker's saved
  // session (on Actions it rides the usage artifact; locally it is on the box); every other entry starts fresh.
  let restored = null;
  // A continued pause resumes its own session when it carries over (enterStage restored it), whatever the policy.
  if (continued) restored = continued.session ?? { id: null, from: continued.from, reason: continued.carry };
  else if (inputs.resumePolicy === "fix-passes" && rebaseConflict) restored = await restoreTranscript({ repo, issue, token: inputs.githubToken || token.token, checkout: st.checkout, workDir: join(usageDir, ".."), harness: inputs.harness, seal: usageSeal({ key: sealKey, publish: inputs.publishTranscripts, payload: eventPayload(), readRepo: () => getRepo(repo, { token: inputs.githubToken || token.token, noRateWait: true }) }) });
  if (restored?.id) session.id = restored.id;
  // Every stage says how it entered, resumed or fresh and why, in its progress and in result.json: a continued pause
  // (`continued`), or a pause not continued, naming the guards that changed (`changed`).
  st.reentry = continued
    ? { resumed: !!restored.id, continued: true, from: continued.from, reason: restored.id ? null : continued.carry }
    : entry?.reason
      ? { resumed: false, from: entry.from, reason: entry.reason, changed: entry.changed }
      : restored
        ? { resumed: !!restored.id, from: restored.from ?? null, reason: restored.id ? null : restored.reason }
        : { resumed: false, from: null, reason: inputs.resumePolicy !== "fix-passes" ? "resume policy is fresh" : rebase.mode ? "a clean rebase runs no session" : "a new run" };
  const entered = continued ? `continued the paused work pass from ${st.reentry.from} on its kept checkout, ${st.reentry.resumed ? `resumed session ${restored.id.slice(0, 8)}` : `fresh session (${st.reentry.reason})`}` : st.reentry.resumed ? `resumed session ${restored.id.slice(0, 8)} from ${st.reentry.from}` : `fresh (${st.reentry.reason})`;
  await st.progress(`re-entry: ${entered}`, { step: "setup", session: entered, resumed: !!st.reentry.resumed });
  const unpriced = unpricedCodex(inputs.harness, inputs.model, { gateway: !!inputs.codexVercelAiGatewayKey });
  if (unpriced) {
    log(`warning: ${unpriced}`);
    await st.progress(`unpriced: ${unpriced}`, { step: "setup", unpriced });
  }
  const budgetLeft = () => (passCap() > 0 ? Math.max(0, passCap() - sumSpend(records).usd) : 0);
  // The passes that died, each one's record as decideExit names it; `died` is their count.
  const deaths = [];
  let died = 0;
  const death = (r) => {
    deaths.push({ error: r?.error ?? null, cutOff: r?.cutOff, lostToOutage: r?.lostToOutage });
    died = deaths.length;
  };
  let rec = null;
  // Whether the work run has been recorded as reading the decisions. Only the work run is told to apply them: a
  // conflict pass is told only to resolve its files, and a fix pass only to make validation green.
  let fedDecisions = false;
  // The plan.md and plan.json the mid-run stop read (the hand-off tick), when it stopped the harness.
  let stoppedPlan = null;
  let stoppedProofs = null;
  // A send-back's conflict pass (#1206): the brief and nothing else, on Pendulum's draft merge (update.mjs conflictBrief).
  const conflictPrompt = rebaseDraft ? conflictBrief({ branch, defaultBranch, draft: rebaseDraft, regenerate: inputs.regenerate, decisions }) : "";
  // Each kind of pass's effort (choice.mjs stageEfforts): every pass that brings the PR up to date with its base (a
  // send-back's conflict pass and its reruns, its rebase stage's fix passes, the catch-up conflict pass, the regeneration
  // fix passes after a conflict) at rebase_effort, else at the worker's.
  const efforts = stageEfforts(inputs, { rebaseMode: rebase.mode, rebaseConflict });
  // A project's parent with a sub-issue still open (lib/project.mjs): this stage compares the parent's list with its
  // goal and builds nothing. Each read is a session of its own, so the reader's list is answered before it is shown the
  // parent's list and the sub-issues. What it finds goes on the parent in one comment; the lines with no home are one
  // Question, and with none the parent waits for its sub-issues, which go on either way.
  // What a judging read's session gets: the harness's own environment without the worker's secrets, which a read of
  // issue text has no use for.
  const secretNames = Object.keys(packShellSecrets(shellSecrets));
  const readEnv = Object.fromEntries(Object.entries(harnessEnv).filter(([k]) => !secretNames.includes(k)));
  // An issue's title and text as its author and editors vouch for them (objective-trust.mjs), or null: one Pendulum
  // does not trust reaches no judge's or reader's prompt.
  const vouched = (n) => objectiveTrusted(repo, n, token).then((t) => (t.ok ? { number: n, title: t.title, body: t.body } : null));
  // One judging read of this stage (a project's compare, a linked set's judgement): a session of its own on the work
  // harness, its answer by `schema`, its cost in this stage's records.
  const judgeCall = async (prompt, schema, label) => {
    const live = liveActivity(st.progress, { harness: inputs.harness, model: inputs.model, tick: () => io.tick() });
    const pass = await runHarness({ onLine: live.onLine, onPass: live.onPass, onResume: live.onResume, harness: inputs.harness, model: inputs.model, effort: efforts.work, prompt, freshPrompt: prompt, maxUsd: budgetLeft(), cwd: st.checkout, env: readEnv, timeoutMs: remainingMs(deadlineAt), eventsFile, label, schema });
    records.push(pass);
    st.passes += 1;
    return pass.structured ?? null;
  };
  // A linked set this Objective was named to judge (lib/project-group.mjs): whether it and the Objectives its
  // dependencies join are one project with no parent. A notice only: whatever the call says, or fails to say, is
  // recorded on every member at once, a set read as one goal gets its drafted parent in this Objective's comment, and
  // this stage goes on to its own work.
  if (!rebase.mode && !kids.total) {
    try {
      const group = groupIn(await listComments(repo, issue, token), issue, ownNote);
      if (group && !group.verdict) {
        let found = { verdict: "none" };
        try {
          await st.progress(`reading whether ${group.members.length} linked Objectives are one project`, { step: COMPARE_STEP, harness: inputs.harness, model: inputs.model || null });
          const members = (await Promise.all(group.members.map((n) => (n === issue ? { number: n, title: issueData.title, body: issueData.body } : vouched(n))))).filter(Boolean);
          const answer = members.length > 1 ? await judgeCall(judgePrompt({ members, tag: randomBytes(8).toString("hex") }), JUDGE_SCHEMA, "group") : null;
          const draft = draftOf(answer);
          found = { verdict: draft ? "project" : "none", draft, why: String(answer?.why ?? "").slice(0, 300) };
        } catch (e) {
          if (e instanceof UsageLimitReached) throw e;
          log(`linked set: not judged (${String(e?.message || e).slice(0, 160)}); recorded as read, and this Objective goes on`);
        }
        // This Objective's own comment first: it carries the draft.
        for (const n of [issue, ...group.members.filter((m) => m !== issue)]) await upsertComment(repo, n, groupMark(n), groupNote({ members: group.members, judge: issue, on: n, ...found }), token).catch((e) => log(`linked set: #${n}: ${String(e?.message || e).slice(0, 120)}`));
      }
    } catch (e) {
      if (e instanceof UsageLimitReached) throw e;
      log(`linked set: ${String(e?.message || e).slice(0, 160)}; this Objective goes on with its own work`);
    }
  }
  if (kids.open > 0) {
    await st.progress(`compare: ${kids.open} of ${kids.total} sub-issues open; comparing this project's list with its goal`, { step: COMPARE_STEP, harness: inputs.harness, model: inputs.model || null });
    // The reader runs on the reviewer's harness and model as a review stage would choose them (choice.mjs
    // compareReader), not the work's: a list by the model that wrote the first one shares its blind spots. On another
    // harness than the work's it needs that harness's own credential, read here as the review stage reads it and
    // masked with the stage's own. Where this stage's route did not prepare that harness (the Action installs the
    // work harness alone for a work stage), or no credential is read, the work harness reads, and the comment says so.
    const otherCred = readerChoice && readerChoice.harness !== inputs.harness ? await credentialEnv({ harness: readerChoice.harness, credential: inputs.credential, inputs, env: reviewerStageEnv(process.env) }).catch((e) => ({ failed: String(e?.message || e).slice(0, 160) })) : null;
    const reader = { env: readEnv, ...readerPick({ chosen: readerChoice, work: { harness: inputs.harness, model: inputs.workReviewerModel || inputs.model || "", effort: efforts.work }, cred: otherCred }) };
    if (reader.cred) {
      st.readerCred = reader.cred;
      for (const v of Object.values(reader.cred)) mask(v);
      const readerBase = scrubbedEnv(reviewerStageEnv(childBase, process.env));
      // What that harness is launched with (its agents, skills and instructions), as a review stage sets its reviewer up.
      await installPlugin(st.checkout, PLUGIN_ROOT, { harness: reader.harness, models: { reviewer: reader.model }, env: readerBase });
      reader.env = { ...readerBase, ...reader.cred, ...handed({ ...io.env, PENDULUM_ISSUE: String(issue), PENDULUM_BRANCH: branch }) };
    }
    if (reader.stoodIn) log(`compare: read on ${inputs.harness}, the work's harness: ${reader.stoodIn}`);
    // `same`: the call goes on in the session of the one before it (the reader's follow-up on its own list); with no
    // session to go on from, it is not made.
    let readerSession = null;
    // The model that read, for its comment: the fallback reviewer once a call moved to it (`fallback`).
    let readBy = reader.model;
    const call = async (prompt, schema, label, { same = false } = {}) => {
      if (same && !readerSession) return null;
      const live = liveActivity(st.progress, { harness: reader.harness, model: reader.model, tick: () => io.tick() });
      const pass = await runHarness({ onLine: live.onLine, onPass: live.onPass, onResume: live.onResume, harness: reader.harness, model: reader.model, effort: reader.effort, fallback: true, prompt, ...(same ? { resume: readerSession } : { freshPrompt: prompt }), maxUsd: budgetLeft(), cwd: st.checkout, env: reader.env, timeoutMs: remainingMs(deadlineAt), eventsFile, label, schema });
      records.push(pass);
      st.passes += 1;
      readerSession = pass.sessionId ?? null;
      if (readBy) readBy = pass.model ?? readBy;
      return pass.structured ?? null;
    };
    async function compareWithGoal(decisions) {
      const children = await projectChildren(vouched);
      // The repository's other open projects have their own lists. What they cover is accounted for.
      const open = await restCall(`repos/${repo.full}/issues?state=open&labels=${encodeURIComponent(inputs.objectiveLabel)}&per_page=100`, { ...token, paginate: true });
      const others = (await pooled(otherProjects({ issue: issueData, open: open || [], children }), ISSUE_READS, async (o) => vouched(o.number).then((v) => v && { number: o.number, title: v.title, entries: acceptanceEntries(v.body) }))).filter(Boolean);
      return compare({ issue, title: issueData.title, outside: outsideAcceptance(issueData.body), entries: proofEntries, children, others, decisions, has: (p) => existsSync(join(st.checkout, p)), call, tag: randomBytes(8).toString("hex") });
    }
    let end;
    let prior = null;
    try {
      // Its record's time is when the decisions it read were read: a comment made while it runs is after it, and due.
      const readAt = new Date().toISOString();
      const said = await decisionsNow();
      prior = compareIn(await listComments(repo, issue, token), issue, ownNote);
      end = await compareWithGoal(said);
      if (!end.failed) await upsertComment(repo, issue, compareMark(issue), compareNote(end.outcome, { plain: sanitize, sha: end.sha, at: readAt, total: end.total, commit: base, asked: !!compareQuestion(compareAsks(end.outcome, prior)), settled: !!(prior?.asked || prior?.settled), reader: `${readBy || `${reader.harness}'s default model`} on ${reader.harness}${reader.stoodIn ? `, the work's harness: ${reader.stoodIn}` : ""}` }), token);
    } catch (e) {
      // A usage limit, an outage or a harness refused its start ends the stage as it ends any other; none is a compare that failed.
      if (e instanceof UsageLimitReached || outageMet(e) || e instanceof GitRefusal) throw e;
      end = { failed: `its read or write on GitHub (${String(e?.message || e).slice(0, 160)})` };
    }
    if (end.failed) {
      const reason = `this project's list could not be compared with its goal: ${end.failed} gave no answer`;
      await applyWork({ reason, cause: "pendulum" });
      await finish("blocked", reason);
      return;
    }
    const asks = compareAsks(end.outcome, prior);
    const question = compareQuestion(asks);
    if (question) {
      await applyWork({ pr: null, exit: "question", reason: compareAsked(asks), question, stage: "work", askOnIssue: true });
      await finish("question", compareAsked(asks));
      return;
    }
    const homeless = end.outcome.uncovered.length + end.outcome.missing.length;
    await finish("waiting", `compared with its goal: ${homeless ? `${homeless} planned nowhere, asked before (Pendulum's comment on this issue lists them)` : "every line is planned"}; it proves the whole once its ${kids.open} open sub-issue${kids.open === 1 ? " has" : "s have"} closed`, null, null, { event: "sub-issues", on: `${kids.open} open`, until: new Date().toISOString() });
    return;
  }
  // A continued pause: its resumed session is told where it stands and the new hand-off folders; a fresh session on the
  // kept checkout gets the task card and what the checkout holds (lib/continue.mjs).
  const workPrompt = continued ? keptPrompt(prompt, { note: installNote, memory: !!continued.memory }) : recovered ? `${prompt}\n\nThe interrupted work pass committed candidate source ${recovered.head} (tree ${recovered.tree}). This checkout has that clean commit. Continue from it. No command result carried over; run the required validation before delivery.` : prompt;
  const resumedPrompt = continued ? continuePrompt(io.dirs, { note: installNote, memory: !!continued.memory }) : conflictPrompt;
  // The plan's Needs-Handover lines (handover.mjs plannedHandovers): the hand-over notice goes on the issue as the plan
  // is written, once, unless one is there already.
  let handoverNoticed = false;
  const planHandover = (plan) => {
    const named = plannedHandovers(plan, protectedList);
    if (handoverNoticed || !named.length) return;
    handoverNoticed = true;
    handoverUpFront(repo, issue, { named }, token).then(
      (wrote) => wrote && log(`the plan needs ${named.join(", ")}: the hand-over notice is on the issue`),
      (e) => log(`hand-over notice: ${e.message.slice(0, 120)}`),
    );
  };
  // The work pass's pause, while it runs (not a send-back's conflict pass): the four guards as they stand when it ends on
  // its usage limit, which the next work stage here weighs (lib/continue.mjs).
  // A conflict pass before the work pass (#1321) leaves no work source to restore, as a send-back's does: its draft
  // holds the conflict markers. The work pass's own record follows the merge's push, below.
  if (local && !rebase.mode && inputs.harness === "codex") recordSourceAttempt(join(usageDir, ".."), usageDir, firstDraft ? {} : await sourceGuards());
  // A pass that stopped blocked after progress (logic.mjs unfinishedBlock) gets another pass on the same branch, briefed
  // on what is left (#1047), for as long as passes keep making progress. `granted`: the passes either rule added; `carried`: the plan items
  // the passes before claimed; `doneCommits`: their commits; `lastWhy`: the last one's reason; `brief`: the note below
  // the next pass's task card. A stage continuing a pause that met a further pass starts with what that stage's record
  // kept (continue.mjs furtherOf, #1078): the kept checkout holds those passes' commits, so the PR still claims their items.
  // `dropped`: the items a plan of theirs dropped, which no claim may deliver once the plan.json that dropped them is
  // gone with the paused stage's hand-off folders; `passStart`: the head the running pass began on, which the pause
  // records so the continued pass's progress counts the commits it made before the pause.
  const kept = continued ? furtherOf(continued.pause?.further) : null;
  let granted = 0;
  let carried = kept?.carried ?? [];
  let dropped = kept?.dropped ?? [];
  let doneCommits = kept?.commits ?? 0;
  let lastWhy = kept?.why ?? "";
  let passStart = null;
  const droppedNow = () => [...new Set([...dropped, ...(parsePlan(io.files()[PLAN_FILE]).drop || []).map((x) => x.id)])];
  // The paused stage's earlier passes' brief: its plan.json is not read here ($PENDULUM_OUT is new and empty).
  let brief = kept && (carried.length || doneCommits) ? continueBrief({ why: lastWhy, carried, commits: doneCommits, paused: true }).text : "";
  if (kept && (carried.length || doneCommits)) log(`the paused stage's earlier passes left ${doneCommits} commit(s)${carried.length ? ` and claimed items ${carried.join(", ")}` : ""}: this stage's claim keeps them`);
  // The pause's own head, when the kept checkout still builds on it: the commits the stopped pass made count as this pass's.
  const keptStart = await keptPassStart((args) => outbox.agentGit(args), kept);
  // The record of the last pass that worked on a conflict (a send-back's, or the one before a resumed work pass, #1321;
  // then its one more pass or a regeneration fix pass): a conflict left unresolved after it was cut off is the provider's stop
  // (logic.mjs decideExit `conflictPass`).
  let conflictPass = null;
  const { handover, splitOnPr, prepareHandover } = openWorkHandover(job, st, { io, outbox, branch, defaultBranch });
  const installs = mergeInstallers(job, st, { install, installTree, childBase, afterMerge: setup.afterMerge }, { ...ends, installDeps });
  const { mergeInstall, blockedOnMerge } = installs;
  const installOnMerge = async () => (!rebase.scripts.behind || await rebase.scripts.recheck()) && installs.installOnMerge();
  // The conflict pass's generated files, before the push: the regeneration check on those paths, its red handed to fix
  // passes as a validation red is; still red, the pass is unresolved and nothing goes out.
  const regenerateFirst = async (met) => {
    // One that fails again is the stage's install Block (blockedOnMerge), not the generated files'.
    const ended = await mergeInstall();
    if (ended.block || ended.finished) return "the install on Pendulum's merge failed";
    const g = await validationLoop({ onPhase: st.progress, progress: st.progress, outbox, checkout: st.checkout, commands: [], checks: null, regeneration, harness: inputs.harness, effort: efforts.regeneration, model: inputs.model, maxUsd: passCap(), spentUsd: sumSpend(records).usd, session, taskCard: prompt, env: harnessEnv, deadlineAt, eventsFile, io, drift, progressCheck: openProgressCheck({ inputs, stage: decisionStage }) });
    records.push(...g.usage);
    st.passes += g.passes || 0;
    conflictPass = lastPass(g.usage) ?? conflictPass;
    if (g.died) death(g.harness);
    if (g.harness?.timedOut) rec.timedOut = true;
    if (g.harness?.budgetExceeded) rec.budgetExceeded = true;
    if (g.harness?.refusal) rec.refusal = g.harness.refusal;
    return g.green ? "" : `the generated files it left (${met.join(", ")}) are not what the regeneration command \`${regeneration?.ran() || inputs.regenerate}\` writes on the rebased branch`;
  };
  // A send-back's conflict pass (#1206, #1595): Pendulum builds the merge from what the pass chose and checks
  // exact facts (update.mjs resolveMerge), whatever ended the pass; nothing of it is pushed unless they hold. Blocked
  // naming the files, with no validation run; a cap, death or refusal that ended it stays the reason (decideExit puts
  // those first). A failed fact gets one more pass: a worker pass within the stage's max_usd and deadline, like the
  // catch-up conflict pass below; none after a cap, a refusal or a second death, and none with no budget left, since a
  // harness reads a cap of 0 as none.
  const spent = () => passCap() > 0 && budgetLeft() <= 0;
  const stopped = () => {
    const timedOut = rec?.timedOut || remainingMs(deadlineAt) <= 0;
    const budgetExceeded = rec?.budgetExceeded || spent();
    return timedOut || budgetExceeded || rec?.refusal || died >= 2 ? { timedOut, budgetExceeded } : null;
  };
  const rerunnable = () => {
    if (rec && spent()) rec.budgetExceeded = true;
    return !stopped();
  };
  const conflictRerun = async (brief) => {
    const resume = session.canResume ? session.id : null;
    const live = liveActivity(st.progress, { harness: inputs.harness, model: inputs.model, tick: () => io.tick() });
    const pass = await runHarness({ onLine: live.onLine, onPass: live.onPass, onResume: live.onResume, harness: inputs.harness, model: inputs.model, effort: efforts.conflict, prompt: brief, freshPrompt: brief, maxUsd: budgetLeft(), resume, cwd: st.checkout, env: harnessEnv, timeoutMs: remainingMs(deadlineAt), eventsFile, label: "conflict" });
    await live.finish();
    records.push(pass);
    conflictPass = pass;
    // A conflict pass before the work pass (#1321) is the stage's record until the work pass runs.
    rec ??= pass;
    if (pass.sessionId) session.id = pass.sessionId;
    if (pass.timedOut) rec.timedOut = true;
    if (pass.budgetExceeded || (passCap() > 0 && sumSpend(records).usd >= passCap())) rec.budgetExceeded = true;
    if (pass.refusal) rec.refusal = pass.refusal;
    if (crashed(pass)) death(pass);
    await io.collect();
    // #1425: a pass that ran no turn (its fresh session too, where a resume could not start) did nothing: not run.
    return pass;
  };
  // What every conflict of this stage hands resolveMerge (update.mjs): its conflict pass (one told what Pendulum's exact
  // check found says so on the card), whether one more may run, and the pass's exit record, cleared before each pass.
  const merging = {
    run: async (brief, { again = false } = {}) => {
      if (again) await st.progress("conflict: one more pass on what Pendulum's check found in the merge", { step: "conflict", model: inputs.model || null, effort: efforts.conflict || null });
      return conflictRerun(brief);
    },
    more: rerunnable,
    regenerate: inputs.regenerate ? { check: regenerateFirst, command: inputs.regenerate } : null,
    exit: async () => exitFromOut(await io.collect()),
    clear: () => io.clear([EXIT_FILE]),
    // A pass resolveMerge runs itself reads $PENDULUM_IN as GitHub stands now; a send-back's work loop rendered for its own.
    render: () => io.render(),
    keep: keepWork,
    decisions,
  };
  const resolveDraft = async (draft, cause) => {
    conflictPass = null;
    if (draft.conflicts.length) await st.progress(`conflict with ${defaultBranch}: harness ${inputs.harness} resolves it`, { step: "conflict", base: defaultBranch, files: draft.conflicts.slice(0, 100), count: draft.conflicts.length, model: inputs.model || null, effort: efforts.conflict || null });
    // Only a Question written by this pass belongs to the merge. Keep the work pass's exit and claims.
    const own = await exitSince({ written: () => io.exitWritten(), read: merging.exit });
    return resolveMerge({ outbox, draft, branch, defaultBranch, cause, ...merging, ...own });
  };
  // #1321: a resumed work pass whose branch conflicts with the default branch (`firstDraft`) first gets what a send-back's
  // conflict stage gets: Pendulum's draft merge, one conflict pass on its conflicted files, the merge built, checked
  // (update.mjs resolveMerge) and pushed. The work pass then goes on from that merge, never from a stale base that invites a
  // rebase of the worker's own, which the push refuses. Left unresolved, refused, or ended by a cap, a refusal or a second
  // death, no work pass runs and the stage Blocks on that (decideExit), as a send-back's does.
  let firstUnresolved = "";
  let firstStop = false;
  // Why it stopped the stage, as it happened: what decideExit reads first (a cap, a refusal, a second death, a refused
  // push, an unresolved file) decides the Block; this is the exit record's reason behind it.
  let firstStopWhy = "";
  if (firstDraft) {
    // #1498: a draft whose only conflicts are lockfiles Pendulum regenerates gets no pass: resolveMerge builds it.
    if (firstDraft.conflicts.length) {
      await st.progress(`conflict with ${defaultBranch}: harness ${inputs.harness} resolves it before the work pass`, { step: "conflict", base: defaultBranch, files: firstDraft.conflicts.slice(0, 100), count: firstDraft.conflicts.length, model: inputs.model || null, effort: efforts.conflict || null });
    }
    firstUnresolved = await resolveMerge({ outbox, draft: firstDraft, branch, defaultBranch, cause: "since its last stage", ...merging });
    if (await blockedOnMerge()) return;
    const pushedFirst = !firstUnresolved && (await outbox.push());
    // What the conflict pass recorded under the PR's Assumptions (its pr.md) is on the PR before the work pass's render
    // reads the PR; the PR's closing line stays as it is, and the stage's own publish follows the work pass.
    if (!firstUnresolved && openPr && typeof io.files()["pr.md"] === "string") {
      await publishPr(repo, { outbox, branch, base: defaultBranch, issue, issueTitle: issueData.title, prText: io.files()["pr.md"], splitPart: splitOnPr(), pr: openPr }, token).catch((e) => {
        if (e.code === "closing-refs") st.publishRefused = e.message;
        log(`PR could not be updated with the conflict pass's assumptions: ${String(e?.message || e).slice(0, 200)}`);
      });
    }
    // What its checks spent after the pass (regeneration fix passes) counts too: a work pass
    // with no budget left never starts, since a harness reads a cap of 0 as none.
    if (rec && passCap() > 0 && budgetLeft() <= 0) rec.budgetExceeded = true;
    const capped = rec?.timedOut ? "its time cap" : rec?.budgetExceeded ? "its dollar cap" : rec?.refusal ? "a provider's refusal" : died >= 2 ? "a second death" : "";
    firstStopWhy = st.publishRefused || firstUnresolved || (!pushedFirst ? `Pendulum's merge of ${defaultBranch} into ${branch}, its conflicts resolved, was not pushed${outbox.error ? `: ${outbox.error}` : ""}; no work pass ran` : capped ? `the conflict pass before the work pass reached ${capped}; Pendulum's merge of ${defaultBranch} was pushed, and no work pass ran` : "");
    firstStop = !!firstStopWhy;
    if (pushedFirst) log(`Pendulum's merge of ${defaultBranch} into ${branch}, its conflicts resolved, pushed as ${outbox.expected().slice(0, 7)}${firstStop ? "" : "; the work pass goes on from it"}`);
    if (!firstStop && !(await installOnMerge())) return;
    // The work pass is a fresh one of its own: its record, deaths, session and Block cause are not the conflict pass's.
    if (!firstStop) {
      rec = null;
      conflictPass = null;
      session.id = null;
      deaths.length = 0;
      died = 0;
      // The work pass's source attempt is on the merge now (local mode's Codex record, above).
      if (local && inputs.harness === "codex") recordSourceAttempt(join(usageDir, ".."), usageDir, await sourceGuards());
    }
  }
  if (local && !rebase.mode) st.pauseNow = async () => pauseRecord({ branch: outbox.expected(), ...(await runGuards()), text: planText, harness: inputs.harness, further: { carried, dropped: droppedNow(), commits: doneCommits, why: lastWhy, passStart } });
  // #1498: a send-back whose draft conflicts only in lockfiles Pendulum regenerates runs no pass: resolveMerge builds it.
  const relockOnly = !!rebaseDraft && !rebaseDraft.conflicts.length;
  // A first draft of lockfiles only runs no pass either; when its merge then stops the stage, no work pass sets `rec`.
  const firstRelockStop = firstStop && !rec;
  if ((rebase.mode && !rebaseConflict) || relockOnly || firstRelockStop) rec = { ok: true, noRun: true, timedOut: false, budgetExceeded: false, error: null, finalText: "", usd: null, tokens: { input: null, output: null, cached: null }, basis: relockOnly || firstRelockStop ? "no harness run: only lockfiles Pendulum regenerates conflict" : "no harness run: clean rebase", harness: inputs.harness, model: inputs.model };
  // A send-back's conflict pass asks its Question in an exit record of its own, never an earlier pass's.
  if (rebaseConflict && !relockOnly) await merging.clear();
  // A pass that stopped blocked with nothing done (logic.mjs causelessBlock) gets one more pass (#926, #1031). `firstWhy`:
  // that first pass's reason, which the second's Block quotes when it stops the same way; `firstNote`: its note.md, which
  // a Block after the retry posts with its own.
  let causeless = 0;
  let stoppedTwice = false;
  let firstWhy = null;
  let firstNote = "";
  for (let attempt = 1; attempt <= 2 + granted && !(rebase.mode && !rebaseConflict) && !relockOnly && !firstStop; attempt += 1) {
    // A later pass with no budget left never starts: a harness reads a cap of 0 as none.
    if (attempt > 1 && passCap() > 0 && budgetLeft() <= 0) {
      rec.budgetExceeded = true;
      break;
    }
    const { head: startHead, known } = await outbox.passRefs(attempt === 1 && keptStart);
    passStart = startHead;
    log(`harness ${inputs.harness}${inputs.model ? ` (${inputs.model})` : ""}, attempt ${attempt}, wall clock ${Math.round(remainingMs(deadlineAt) / 60000)} min, budget ${passCap()}`);
    // A send-back's conflict pass names the conflicted files and the branch they conflict with, for its card's row.
    await st.progress(`harness ${inputs.harness}${inputs.model ? ` (${inputs.model})` : ""} attempt ${attempt}`, { step: "work", harness: inputs.harness, model: inputs.model || null, attempt, rebase: rebase.mode, ...(rebaseConflict ? { base: defaultBranch, files: rebaseDraft.conflicts.slice(0, 100), count: rebaseDraft.conflicts.length, effort: efforts.work || null } : {}) });
    await io.render({ known });
    // The plan.md and plan.json this pass wrote, read on the hand-off's tick: once the plan needs another repository, or
    // states a proof no stage here can run, the harness is stopped there, so the Question costs the plan and not the work.
    // A repository a maintainer has replied about since the ask never stops it (`replied`), so the stop implies the end
    // of the run's Question: the stopping plan is kept for it.
    const planStop = new AbortController();
    const tick = () =>
      io.tick((plan, planJson) => {
        planHandover(plan);
        if (planStop.signal.aborted) return;
        const repoNeed = !!needsOf(plan, new Set([...answered.keys(), ...replied])).reason;
        const hostNeed = !!hostsOf(plan);
        const overParts = !repoNeed && !hostNeed && !proofsOf(planJson) && partsHeld(planJson);
        if (overParts) {
          unbuilt().then((none) => {
            if (!none || planStop.signal.aborted) return;
            log(`plan-time Block: ${overParts.reason}; stopping the harness`);
            [stoppedPlan, stoppedProofs, partsStopped] = [plan, planJson, overParts];
            planStop.abort();
          });
          return;
        }
        if (!repoNeed && !hostNeed && !proofsOf(planJson)) return;
        log(`plan-time Question: ${repoNeed ? "the plan needs another repository" : hostNeed ? "the plan needs a host this stage's sandboxes do not allow" : "the plan states an acceptance entry's proof no stage here can run"}; stopping the harness`);
        stoppedPlan = plan;
        stoppedProofs = planJson;
        planStop.abort();
      });
    const live = liveActivity(st.progress, { harness: inputs.harness, model: inputs.model, tick, drift: drift?.watch({ stage: `work-${attempt}`, goal: GOALS.work, root: st.checkout, plan: io.plan }) });
    const { full, ...call } = workAttempt({ attempt, session, restored, rebaseConflict, resumedPrompt, conflictPrompt, workPrompt, brief });
    // Recorded before the run: a comment posted while it works is unread, and the review's answer pass applies it.
    // Only the decisions that fit the card are recorded; those cut for length stay unread.
    // A continued session's resumed pass reads them all again from $PENDULUM_IN/decisions.md (continue.mjs decisionsFed).
    const fed = fedDecisions ? null : decisionsFed({ decisions, full, continued: !!continued, rebaseConflict });
    if (fed) {
      await st.progress.decisionsRead(decisionsRead(fed));
      fedDecisions = true;
    }
    rec = await runHarness({
      onLine: live.onLine,
      onPass: live.onPass,
      onResume: live.onResume,
      harness: inputs.harness,
      model: inputs.model,
      effort: efforts.work,
      ...call,
      maxUsd: attempt === 1 && !firstDraft ? passCap() : budgetLeft(),
      cwd: st.checkout,
      env: harnessEnv,
      timeoutMs: remainingMs(deadlineAt),
      eventsFile,
      label: `work-${attempt}`,
      signal: planStop.signal,
      settled: io.exitText,
    });
    await live.finish();
    records.push(rec);
    if (rec.sessionId) session.id = rec.sessionId;
    // The restored session ran fresh instead (harness.mjs runHarness: the provider refused its resume, or it could not start).
    if (rec.resumeRefused && attempt === 1 && call.resume) {
      restored = { ...restored, id: null, reason: rec.resumeRefused.unstarted ? "the resume could not start" : "resume refused by the provider" };
      st.reentry = { ...st.reentry, resumed: false, from: restored.from ?? null, reason: restored.reason };
    }
    // Claude enforces max_usd inside the run; Codex and Copilot are checked here after it, on the known dollars: a run
    // of unknown cost (a Copilot run with no priced credits among them, usage.mjs UNKNOWN_WHY) adds none, and the stage
    // goes on.
    if (passCap() > 0 && sumSpend(records).usd >= passCap()) rec.budgetExceeded = true;
    if (rec.refusal) log(`harness ${inputs.harness} was refused by the provider (${rec.error}); not retried`);
    if (!rec.budgetExceeded && !rec.refusal && !rec.timedOut && !crashed(rec) && !rebase.mode) {
      const out = await io.collect();
      const count = startHead ? await outbox.agentGit(["rev-list", "--count", `${startHead}..HEAD`]).catch(() => null) : null;
      const commits = count?.code === 0 ? Number(count.stdout.trim()) : null;
      const record = exitFromOut(out);
      const stoppedEarly = causelessBlock(record, { commits, carried });
      if (stoppedEarly && causeless) stoppedTwice = true;
      if (stoppedEarly && !causeless && remainingMs(deadlineAt) > 0) {
        causeless = 1;
        granted += 1;
        firstWhy = sanitize(record.reason || "", { max: 400 });
        log(`the work pass stopped blocked with nothing done (no commit, plan item or question): one more pass from the same base; it said: ${firstWhy || "no reason"}`);
        await st.progress(`work pass stopped blocked with nothing done; one more pass. It said: ${firstWhy || "no reason given"}`, { step: "work", freshAfterCauseless: true, pass: false });
        // The first pass's note and records are not the second's; its note is kept for a Block.
        firstNote = String(io.files()["note.md"] || "").trim();
        await io.clear(["exit.json", "note.md"]);
        session.id = null;
        if (restored?.id) restored = { ...restored, id: null, reason: "a fresh pass after a causeless Block" };
        continue;
      }
      if (unfinishedBlock(record, { commits, carried }) && remainingMs(deadlineAt) > 0 && !(passCap() > 0 && budgetLeft() <= 0)) {
        granted += 1;
        // Progress resets the nothing-done allowance: a later pass that does nothing gets its one more pass (#1031).
        causeless = 0;
        stoppedTwice = false;
        firstWhy = null;
        firstNote = "";
        carried = [...new Set([...carried, ...(record.delivers || [])])];
        dropped = droppedNow();
        doneCommits += Math.max(0, commits || 0);
        const why = sanitize(record.reason || "", { max: 400 });
        lastWhy = why;
        brief = continueBrief({ why, carried, commits: doneCommits, planText: io.files()[PLAN_FILE], parse: parsePlan }).text;
        log(`the work pass stopped blocked after progress (${commits || 0} commit(s)${carried.length ? `; items ${carried.join(", ")} claimed so far` : ""}): another pass on the same branch; it said: ${why || "no reason"}`);
        await st.progress(`work pass stopped with plan items open after progress; another pass on the same branch. It said: ${why || "no reason given"}`, { step: "work", continuedAfterProgress: true, pass: false });
        await io.clear(["exit.json", "note.md"]);
        session.id = null;
        if (restored?.id) restored = { ...restored, id: null, reason: "a further pass after progress" };
        continue;
      }
    }
    if (rec.budgetExceeded || !crashed(rec)) break;
    // A pass still cut off by its provider or the network after runHarness ran it again (session.mjs diedRetry) is one
    // death and runs no further time: the stage goes on to what the branch holds.
    if (!diedRetry(rec)) {
      death(rec);
      log(`harness process died (${rec.error}), cut off by its provider or the network after its reruns; no further run`);
      break;
    }
    // A resumed session the CLI could not continue falls back to a fresh run with the full prompt.
    if (attempt === 1 && call.resume) {
      log(`resumed session ${restored.id.slice(0, 8)} failed (${rec.error}); running fresh`);
      await st.progress("re-entry: resume failed; running fresh", { step: "work", freshAfterFail: true, pass: false });
      restored = { ...restored, id: null, reason: "resume failed" };
      st.reentry = { ...st.reentry, resumed: false, from: restored.from ?? null, reason: "resume failed" };
      session.id = null;
    }
    death(rec);
    log(`harness process died (${rec.error}); ${died < 2 ? "retrying once" : "second death"}`);
    if (died >= 2) break;
  }
  // Every pass after the work pass (a conflict, a validation fix, the exit record's ask) starts fresh after a pause.
  st.pauseNow = null;
  // A send-back's conflict pass is this stage's pass (rec), then its one more pass or any regeneration fix pass after it.
  if (rebaseConflict) conflictPass = rec;
  // The plan items the PR delivers include those a pass before a further one claimed (#1047), whatever the last pass's
  // exit record names: the branch still holds their commits. Only those the plan still lists as open: a later pass may
  // have dropped, renamed or split one (ledger.mjs claimFault would refuse the claim). `d` absent stays absent.
  // An item a plan of an earlier pass dropped stays out even when no plan.json is left to say so (a pause, #1078).
  const claimWith = (d) => {
    if (!carried.length || !Array.isArray(d)) return d;
    const plan = parsePlan(io.files()[PLAN_FILE]);
    const gone = new Set(droppedNow());
    const live = plan.items ? carried.filter((id) => plan.items.some((i) => i.id === id && !i.done) && !gone.has(id)) : carried.filter((id) => !gone.has(id));
    return [...new Set([...live, ...d])];
  };

  // 6. What the run left behind: the hand-off files, commits, protected paths, the PR. Pendulum pushes and opens the PR;
  // pushes carry no model secret. A stopped Objective's stage goes no further: its stop writes the end.
  await holdIfStopped();
  await io.collect();
  // A plan that needs a change in another repository (its Needs-Repository line, pendulum-objective-plan, lib/one-repo.mjs)
  // or a host this stage's sandboxes do not allow (its Needs-Host line, lib/plan-hosts.mjs), or states a proof no stage
  // here can run (plan.json's `proofs`, lib/proofs.mjs), is a Question at plan time: the harness stops after its plan, and Pendulum runs no validation, fix pass or exit-record call for it. Whatever it committed anyway still goes up, as a draft. A rebase send-back changes no plan.
  const ignoredNeeds = plannedRepos(io.plan()).ignored;
  if (ignoredNeeds) log(`plan: ${ignoredNeeds} Needs-Repository line(s) name no OWNER/NAME (a placeholder): no need`);
  const ignoredHosts = plannedHosts(io.plan()).ignored;
  if (ignoredHosts) log(`plan: ${ignoredHosts} Needs-Host line(s) name no host (a placeholder): no need`);
  // A harness stopped at its plan is asked about that plan, even if it rewrote plan.md or plan.json as it was stopped.
  const needs = needsOf(io.plan()).reason || !stoppedPlan ? needsOf(io.plan()) : needsOf(stoppedPlan);
  const unprovedList = unprovedOf(io.files()[PLAN_FILE]).length ? unprovedOf(io.files()[PLAN_FILE]) : unprovedOf(stoppedProofs);
  const hostNeeds = hostsOf(io.plan()) || (stoppedPlan ? hostsOf(stoppedPlan) : "");
  const planNeeds = [needs.reason, hostNeeds, proofQuestion(unprovedList, facts)].filter(Boolean).join("; ");
  if (planNeeds) log(`plan-time Question: ${planNeeds}`);
  // A plan past max_parts (partsBlock): the stage Blocks as a plan-time Question stops, with nothing validated or asked.
  const partsHold = planNeeds ? null : (partsStopped ?? ((await unbuilt()) ? partsHeld(io.files()[PLAN_FILE]) : null));
  if (partsHold) log(`plan-time Block: ${partsHold.reason}`);
  const planHeld = planNeeds || partsHold?.reason || "";
  // The send-back's conflict pass ran in the work loop above (`rec`); a draft of lockfiles only ran none.
  let unresolved = rebaseDraft ? await resolveMerge({ outbox, draft: rebaseDraft, branch, defaultBranch, ...merging, ...(relockOnly ? {} : { first: rec ?? null }) }) : firstUnresolved;
  if (rebaseDraft && (await blockedOnMerge())) return;
  let pushed = await outbox.push();
  if (rebaseDraft && !unresolved && pushed && !(rec?.timedOut || rec?.budgetExceeded || rec?.refusal || died >= 2) && !(await installOnMerge())) return;
  // #1348: a person's push to the branch during the run, which the push took as its newest state, with commits of the
  // work it could not carry (they conflict with that push): one conflict pass redoes them on the person's head, within the
  // stage's caps, and Pendulum pushes again; validation then decides whether the work is there (a pass that commits
  // nothing may find the person's push holds it). The stage Blocks, naming the commits and where they are kept, only when
  // no pass can run, it ends early, or its own push loses commits again (update.mjs droppedRedoBlock).
  const lostTook = pushed && outbox.took?.lost.length ? outbox.took : null;
  if (lostTook && !planHeld) {
    const kept = `${lostTook.tried.slice(0, 7)}${lostTook.kept ? ` (on GitHub as ${lostTook.kept})` : ""}`;
    const what = `${lostTook.lost.length} of the work's commit(s) conflict with ${lostTook.to.slice(0, 7)}, a push to ${branch} Pendulum did not make`;
    let redo = null;
    if (rerunnable()) {
      log(`${what}: the harness redoes them on it`);
      await st.progress(`conflict with a push to ${branch}: harness ${inputs.harness} redoes ${lostTook.lost.length} commit(s) on it`, { step: "conflict", files: [...new Set(lostTook.lost.flatMap((d) => d.paths))].slice(0, 100), count: lostTook.lost.length, model: inputs.model || null, effort: efforts.conflict || null });
      await conflictRerun(droppedBrief({ branch, took: lostTook }));
      redo = conflictPass;
      pushed = await outbox.push();
    }
    const blocked = pushed ? droppedRedoBlock({ what, kept, pass: redo, died: !!redo && crashed(redo), lostAgain: !!redo && !!outbox.took?.lost.length }) : null;
    if (blocked?.why) outbox.block(blocked.reason);
    pushed = pushed && !outbox.failed;
  }
  // The default branch changed a workflow file during the run and the new branch conflicts with Pendulum's merge of it
  // (outbox.mjs catchUp): GitHub would refuse the branch as it is, so it goes through the conflict path a send-back's
  // does (#1206): Pendulum's draft merge in the checkout, one pass on its conflicted files, the merge built and checked
  // (update.mjs resolveMerge), and Pendulum pushes again. A second conflict is refused there. A plan-time Question spends
  // nothing on it: its draft just does not go up.
  // Never after a conflict pass before the work pass that stopped the stage (#1321): it Blocks on that.
  const catchConflict = () => !firstStop && !pushed && !!outbox.conflict && !outbox.failed;
  // The work's own head, which that push read and GitHub has on no branch: kept in the clone when the stage stops here.
  const caughtHead = catchConflict() ? outbox.head : null;
  const unpushed = async () => unpushedSaid({ branch, defaultBranch, sha: caughtHead, ref: keepWork ? await keepWork(caughtHead) : null });
  if (catchConflict() && remainingMs(deadlineAt) <= 0) rec.timedOut = true;
  if (catchConflict() && !planHeld && !rec.budgetExceeded && !rec.timedOut && !rec.refusal) {
    const cause = `because ${defaultBranch} changed ${outbox.conflict.paths.join(", ")} during the run`;
    const draft = await outbox.draft({ from: outbox.head, onto: outbox.conflict.default }).catch((e) => ({ problem: String(e?.message || e) }));
    const caught = manualConflict(draft, defaultBranch, branch, cause);
    if (draft.problem) outbox.block(`Pendulum could not merge ${defaultBranch} into ${branch} in its mirror: ${draft.problem.slice(0, 200)}; nothing was pushed; ${await unpushed()}`);
    else if (caught) outbox.block(`${caught}; nothing was pushed; ${await unpushed()}`);
    else {
      const on = await outbox.putOnDraft(draft);
      if (on.warning) log(`warning: ${on.warning}`);
      if (on.code !== 0) outbox.block(`the checkout could not be put on Pendulum's draft merge of ${defaultBranch}: ${on.error}; nothing was pushed; ${await unpushed()}`);
      else {
        installs.reset();
        rebase.base = draft.onto;
        const why = await resolveDraft(draft, cause);
        if (await blockedOnMerge()) return;
        if (!why) pushed = await outbox.push();
        if (pushed && !(await installOnMerge())) return;
      }
    }
  }
  // A cap or a plan-time Question that stopped it before any of that: the work is kept as well.
  if (catchConflict() && keepWork) await keepWork(caughtHead);
  // A conflict no pass resolved, and no cap or plan-time Question to name: Blocked with it, not as a run that left no commits.
  if (catchConflict() && !planHeld && !rec.timedOut && !rec.budgetExceeded && !rec.refusal) outbox.block(outbox.error, { cause: outbox.errorCause });
  if (!pushed) log(`push refused: ${outbox.error}`);
  else if (outbox.merged) log(`${defaultBranch} changed ${outbox.merged.paths.join(", ")} since the branch's base: Pendulum merged ${defaultBranch}@${outbox.merged.default.slice(0, 7)} into ${branch} before pushing${outbox.synced ? "" : " (the checkout could not take the merge; the next push builds on it)"}${outbox.lfsWarning ? `; warning: ${outbox.lfsWarning}` : ""}`);
  let { pr: found, delta } = await observe(repo, outbox, { branch }, token);
  const hits = protectedTouched(delta.files, protectedList);
  // A split part's PR says `Refs #N`, every other one `Closes #N`: Closes only when the plan ledger has nothing left once
  // the PR's claim is booked (reconcile.mjs closesWith), the claim the harness's exit.json names now, else the one the
  // PR's records carry. With no ledger yet (the first stage writes it at its exit), or comments that could not be read,
  // it says Refs, which closes nothing; the exit reads them again, and its footer is the one that stands.
  const priorComments = await listComments(repo, issue, token).catch(() => null);
  const splitNow = () => !priorComments || !closesWith(ledgerOf(priorComments, issue), exitsOf(priorComments, issue).records ?? [], (st.pr || found)?.number, claimWith(exitFromOut(io.files())?.delivers) ?? null);
  const publish = async (current) =>
    publishPr(repo, { outbox, branch, base: defaultBranch, issue, issueTitle: issueData.title, prText: io.files()["pr.md"], fallbackBody: lastMessage(inputs.harness, rec), splitPart: splitNow(), pr: current }, token).catch((e) => {
      log(`PR could not be ${current ? "updated" : "opened"}: ${e.message.slice(0, 200)}`);
      if (e.code === "closing-refs") st.publishRefused = e.message;
      // No PR to deliver on because of an outage (network.mjs outageMet): the stage ends on that outage, not on a Block
      // for the missing PR.
      if (!(e.pr || current) && outageMet(e)) throw e;
      return e.pr || current;
    });
  if (found || (delta.count > 0 && !hits.length)) found = await publish(found);
  st.pr = found;
  if (st.pr) io.set({ prNumber: st.pr.number });
  if (st.pr?.html_url) st.progress.link(`PR #${st.pr.number}`, st.pr.html_url);

  /**
   * Whether this stage's rebase keeps the PR's review, asked once. Only Pendulum's own clean one of the head that review
   * covers does (#350): one whose conflict the harness resolved, or of commits written after the review (a Question's
   * answer the work stage wrote before this send-back), goes to the review job, whose reviewer reads them. So does one
   * of a foundation Objective whose review came before the label (handoff.mjs reviewsCover: that job runs the foundation
   * pass alone), and one of a Question's PR marked ready (reconcile.mjs questionReady): its review answers the Question.
   */
  let keeps = null;
  const keepsReview = (on) =>
    (keeps ??= (async () => {
      if (!rebase.mode || !rebasedTo || begun.decision.answers) return false;
      const reviews = await listReviews(repo, on.number, token).catch(() => []);
      const cover = reviewsCover(reviews, issue);
      if (!cover.reviewed || (foundation && !cover.foundation)) return false;
      const scope = await reviewScope(outbox.git, { reviews, comments: prComments, issue, base: outbox.base, head: rebasedTo });
      if (!scope.covered) log(`PR #${on.number}: commits since the head Pendulum's review covers (${String(scope.since || "").slice(0, 7) || "none"}) are more than this rebase; the review job reviews them`);
      return !!scope.covered;
    })());

  // 7. Pendulum's own validation passes, failures back to the harness while its fix passes make progress (validationLoop).
  let validation = null;
  // How many people's pushes the outbox had taken when validation ended (#1348): one taken after is on no validated head.
  let takenAfter = null;
  // Hard stops only; a harness that errored but left commits still gets Pendulum's validation pass.
  const early = decideExit({ harness: { ok: true, died, timedOut: rec.timedOut, budgetExceeded: rec.budgetExceeded, refusal: rec.refusal }, pr: st.pr ? { exists: true, draft: st.pr.draft, body: st.pr.body } : null, commits: delta.count, protectedHits: hits, unresolved, ...pushFields(outbox, unresolved), conflictPass, sessionCap: sessionCapNote(process.env.PENDULUM_STAGE_SESSION_CAP) });
  // A Block or a conflict pass's Question (logic.mjs questionAsked) ends the stage here: nothing is validated.
  refusedExit(st, early);
  const recordValidation = (v) => {
    records.push(...v.usage);
    st.passes += v.passes;
  };
  if (early.exit !== "blocked" && early.exit !== "question" && !planHeld && !firstStop) {
    const { cross, paths } = workChecks(job, st, { branch, outbox, regenerateAt });
    const toReview = await handsToReview({ ok: rec.ok, pr: st.pr, rebase: rebase.mode, cross: cross?.skip() ? null : cross, keeps: keepsReview });
    const beforeValidation = outbox.expected();
    validation = await validatePushed(rebase.scripts, {
      usageDir,
      regeneration,
      onPhase: st.progress,
      progress: st.progress,
      checks: inputs.ciChecks.length && st.pr ? { repo, issue, prNumber: st.pr.number, names: inputs.ciChecks, token: token.token, actionsToken: inputs.githubToken || token.token, stall: inputs.stall } : null,
      outbox,
      checkout: st.checkout,
      commands: inputs.validationRun,
      harness: inputs.harness,
      // A send-back's rebase stage's fix passes are rebase work (stageEfforts).
      effort: efforts.fix,
      model: inputs.model,
      budget: () => ({ maxUsd: passCap(), spentUsd: sumSpend(records).usd }),
      onValidated: recordValidation,
      onConflict: (draft) => workConflict(job, st, { ...tree, ...update, stacked }, { ...installs, installOnMerge, stopped, resolve: resolveDraft, recordSourceAttempt, recordOnPr }, draft),
      readPr: st.pr ? () => getPr(repo, st.pr.number, token) : null,
      session,
      taskCard: prompt,
      env: harnessEnv,
      deadlineAt,
      eventsFile,
      io,
      // Red-check triage (lib/triage.mjs), asked through the stage's decider. Jobs are read and rerun with the job token on
      // Actions (actions: write), the repository token locally.
      triage: st.pr ? openTriage({ inputs, repo, issue, prNumber: st.pr.number, token: token.token, actionsToken: inputs.githubToken || token.token, progress: st.progress, stage: decisionStage, goal: triageGoal(issueData) }) : null,
      drift,
      // Whether a fix pass moved the red closer to green, where the exact checks cannot tell (lib/fix-progress.mjs).
      progressCheck: openProgressCheck({ inputs, stage: decisionStage }),
      // A red of the commands read against the default branch's head before any fix pass (#1103, lib/base-runs.mjs): one
      // that head shares is the default branch's, and its wait is recorded on the PR, so only with a PR.
      baseRuns: st.pr ? openBaseRuns({ checkout: st.checkout, branch: defaultBranch, head: () => outbox.trunk, install, tools: scratch.tools, media: scratch.media, store: (sha, o) => outbox.lfsStore?.(sha, o), file: process.env.PENDULUM_LOCAL_BASE_RUNS || null }) : null,
      // A red of the commands outside the change that a sibling Objective's stage met the same way (#1223,
      // lib/shared-reds.mjs): kept on the PR, so only with one.
      sharedReds: st.pr ? openSharedReds({ repo, issue, prNumber: st.pr.number, token: () => token.token, notify: inputs.notify }) : null,
      // A work pass that ended well hands its pushed head to the review stage without waiting for the required checks:
      // the review waits for them beside its reviewer, and its answer pass fixes a red with the review's comments. A pass
      // whose harness erred waits here (green checks are what outweigh its error).
      handOff: toReview,
      stopOnConflict: !!rec.ok,
      // The hand-over, validated with its change applied (#1105): a red of its own goes to a fix pass like any other.
      handoverLeg: handover, scratch,
    }, { cross, paths }, installOnMerge);
    if (validation.finished) return;
    if (validation.mergeStopped) unresolved = validation.unresolved;
    if (validation.died) death(validation.harness);
    takenAfter = outbox.taken.length;
    if (validation.usage.length && !validation.mergeStopped) await outbox.push();
    const changed = validation.usage.length || beforeValidation !== outbox.expected();
    if (changed) ({ pr: st.pr, delta } = await observe(repo, outbox, { branch, prNumber: st.pr?.number }, token));
    if (changed && (st.pr || delta.count > 0)) st.pr = await publish(st.pr);
  }
  // Nothing pushed but a hand-over: validated with its change applied on the checkout as it is (#1105), before it goes
  // on the issue; a red of its own goes to a fix pass, and one still red Blocks with it.
  const validateOnly = async () => {
    // The checkout's HEAD and tracked files (committed or not): a fix pass may change neither, since nothing else goes out.
    const headOf = async () => `${(await outbox.agentGit(["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => null))?.stdout?.trim() ?? ""} ${await worktreeTree(st.checkout, harnessEnv, { tracked: true })}`;
    const before = await headOf();
    const v = await validationLoop({ usageDir, onPhase: st.progress, progress: st.progress, outbox, checkout: st.checkout, commands: inputs.validationRun, checks: null, harness: inputs.harness, effort: inputs.effort, model: inputs.model, maxUsd: passCap(), spentUsd: sumSpend(records).usd, session, taskCard: prompt, env: harnessEnv, deadlineAt, eventsFile, io, drift, progressCheck: openProgressCheck({ inputs, stage: decisionStage }), label: "hand-over validation", handoverLeg: handover, scratch, handoverOnly: true, onValidated: recordValidation });
    const changed = v.usage.length && (await headOf()) !== before;
    if (v.died) death(v.harness);
    validation = v;
    if (!v.green && !v.question && !v.harness?.budgetExceeded && !v.harness?.timedOut) return `the hand-over fails the repository's validation with its change applied${v.command ? ` (${v.command})` : ""}${v.stalled ? `: ${v.stalled}` : v.stuck ? `: ${v.stuck.reason}` : ""}`;
    // The whole change is the hand-over: a fix pass that committed to the branch made it something else, unvalidated.
    if (changed) return "a fix pass of the hand-over's validation changed the branch's files, though the whole change is the hand-over; nothing was pushed";
    return "";
  };
  const handoverRed = !outbox.failed && !firstStop && !st.pr && !delta.count && !planHeld && rec.ok && !rec.timedOut && !rec.budgetExceeded && !rec.refusal && (await io.handoverBuilt().catch(() => null)) ? await validateOnly() : "";

  // Green validation on an open PR outweighs a harness error code (max turns, a late tool failure, a pass its provider
  // cut off), as do its commands passed on the head a conflict then ended the checks of (logic.mjs validationOutweighs);
  // with no validation commands at all, the harness's own verdict stands. A validation fix run that died is a death
  // that leaves its red standing (exitValidation); a deadline or budget reached during it is that cap.
  const evidenceOk = !!st.pr && validationOutweighs(validation, splitValidation(inputs.validation).whole.length);
  const movedAfter = takenAfter !== null && outbox.taken.length > takenAfter;
  // Capture what was checked before the exit-record and plan asks. Only a later edit can have missed a green run.
  const workHandover = (previous = null, changed = false) => {
    const failed = changed || !pushed || (!st.pr && delta.count > 0) || handoverRed;
    const late = !!previous && !previous.refused && (validation?.green || validation?.handedOff);
    const end = { harness: { ...rec, ok: rec.ok || evidenceOk }, validation: movedAfter ? { ...validation, moved: outbox.expected() } : validation, planHeld, question: !!planNeeds, late, failed };
    return prepareHandover(end, splitNow());
  };
  let pending = await workHandover();

  // 8. The exit. The harness's own verdict is its exit record (JSON it wrote, or answered with); a send-back's update is
  // Pendulum's own (#1206: its conflict pass is briefed on its files alone), delivered by construction, and its checks,
  // the guard's and validation's, decide. A provider's refusal is not asked again.
  const refusal = rec?.refusal || validation?.harness?.refusal || null;
  // A conflict pass before the work pass that stopped the stage (#1321) leaves no work pass to ask: its cause decides.
  const asked = rebase.mode ? { record: { exit: "delivered", reason: "", questions: [] }, usage: [] } : firstStop ? { record: { exit: "blocked", reason: firstStopWhy, questions: [] }, usage: [] } : refusal || validation?.mergeStopped ? { record: null, usage: [] } : planHeld ? { record: exitFromOut(io.files()), usage: [] } : await exitRecord({ text: io.files()["exit.json"], harness: inputs.harness, model: inputs.model, effort: inputs.effort, session, cwd: st.checkout, env: harnessEnv, eventsFile, deadlineAt, maxUsd: passCap(), spentUsd: sumSpend(records).usd, after: lastPass(records) });
  records.push(...asked.usage);
  if (asked.usage.length) log(`exit record asked from the harness: ${asked.record.exit}`);
  if (carried.length && asked.record) asked.record = { ...asked.record, delivers: claimWith(asked.record.delivers || []) };
  // The question check may have turned QUESTION: items into assumptions: the PR body and plan comment follow pr.md and plan.md.
  if (asked.checked) {
    await io.collect();
    if (st.pr) st.pr = await publish(st.pr);
  }
  // The path checks the validation ended green with, named in the PR body (#1106); a later publish keeps the line.
  if (validation?.green && !outbox.failed) st.pr = await pathChecksOnPr(repo, st.pr, { issue, line: validation.pathChecks }, token);
  // A PR that started conflicting during validation is not red: every other gate still decides, and a delivered exit
  // goes to In review for the dispatcher's send-back (a rebase onto the default branch first), not to the reviewer.
  const conflict = !!validation?.conflict;
  if (asked.usage.length) pending = await workHandover(pending);
  // A Question about a red that waits for the hand-over carries Pendulum's way on; none standing, its Block (#1455).
  const decision = awaitedExit(validation, (v) => decideExit({
    harness: { ...rec, ok: rec.ok || evidenceOk, died, deaths, refusal, timedOut: rec.timedOut || validation?.harness?.timedOut, budgetExceeded: rec.budgetExceeded || validation?.harness?.budgetExceeded, progressUnknown: validation?.harness?.progressUnknown },
    pr: st.pr ? { exists: true, draft: st.pr.draft, body: st.pr.body } : null,
    commits: delta.count,
    validation: exitValidation(v),
    protectedHits: protectedTouched(delta.files, protectedList),
    unresolved,
    ...pushFields(outbox, unresolved),
    conflictPass,
    record: asked.record,
    recordBasis: asked.basis,
    planNeeds,
    sessionCap: sessionCapNote(process.env.PENDULUM_STAGE_SESSION_CAP),
    ciChecks: inputs.ciChecks,
    answered: decided.map((d) => d.entry),
    handoverRefused: handoverRed || pending.refused,
    handoverOnly: !st.pr && !delta.count && (!!pending.handover || !!pending.carried),
    handoverCarried: pending.carried,
    parent,
    projectLines,
  }));
  if (firstStop && !firstUnresolved && outbox.failed) decision.reason = firstStopWhy;
  refusedExit(st, decision);
  if (partsHold) {
    for (const k of ["fix", "next", "question", "deniedHosts", "missingSecrets", "unprovenEntries", "ownBlock"]) delete decision[k];
    Object.assign(decision, { exit: "blocked", reason: partsHold.reason, cause: "work" });
  }
  // The second pass after one with nothing done stopped the same way (#926, #1031): the Block quotes both reasons.
  if (stoppedTwice && decision.exit === "blocked" && asked.record?.exit === "blocked") decision.reason = `${decision.reason}; ${causelessAgain(firstWhy)}`;
  // The plan ledger (lib/ledger.mjs): the plan this stage leaves (plan.json, checked against the ledger on the plan
  // comment) and what its PR claims (exit.json's `delivers`). A plan or claim that cannot stand Blocks the exit; a
  // Blocked exit keeps its reason and what of them stands. The ledger goes on the plan comment, the claim on the exit's
  // record (only the PR's merge books it), and the PR's footer says what the ledger leaves: Refs while plan items are
  // left after the claim, Closes when none is. A send-back's rebase claims nothing new: the PR's claim stands, and its
  // stand-in record is Pendulum's, not the harness's, so it is not read at all.
  // One listing of the issue's comments decides it (the plan comment, ledger.mjs planHomeIn, and the exit records); a
  // read that fails is this exit step's failure, never "no ledger" or "no merged part".
  // A plan or claim fault the harness made goes back to its own session (session.mjs planCheckAtExit, #858), quoting the
  // fault and the ids, while each ask fixes something and the stage's max_usd and wall clock last; a proof that names a
  // command or check this stage does not run is such a fault (#1136), on a Block only for an entry its unproven-entry
  // hold names, never a Question. $PENDULUM_OUT is read again after each, and only a fault left then Blocks, listing
  // the ids. It runs here, before the stop's last read and the exit's commit, like the exit record's ask: a stop during it
  // ends the stage as a stop, and what it throws (a usage limit, an outage) ends the stage on that. A pass that changed
  // the checkout Blocks, and nothing of it is pushed.
  let planEnd = null;
  let lateUnproved = [];
  let lateAsked = false;
  if (st.pr && !rebase.mode && !planHeld && !validation?.mergeStopped) {
    const read = await exitStep(decision, PLAN_LEDGER_FAILED, async () => {
      const comments = await listComments(repo, issue, token);
      return { exits: exitsOf(comments, issue).records ?? [], ledger: planOf(comments, issue)?.ledger ?? null };
    });
    if (read) {
      const { exits, ledger } = read;
      const entries = acceptanceEntries(issueData.body);
      const claimed = (asked.record ?? exitFromOut(io.files()))?.delivers;
      let reasked = false;
      let changed = "";
      const check = async () => {
        const planText = io.files()[PLAN_FILE] ?? null;
        const claim = reasked ? (claimWith(exitFromOut(io.files())?.delivers) ?? claimed) : claimed;
        return planExit({ ledger, planText, entries, claim, ...outbox.planFence(), exit: decision.exit, parts: mergedPartsOf(exits).length, claims: !rebase.mode, pr: st.pr.number, issue, merged: await donePrs(repo, planText, ledger, token), followed: mergedPartsOf(exits), facts: rebase.mode ? null : facts, held: decision.unprovenEntries });
      };
      const asker = refusal ? null : harnessAsker({ harness: inputs.harness, model: inputs.model, effort: inputs.effort, session, cwd: st.checkout, env: harnessEnv, eventsFile, deadlineAt, maxUsd: passCap(), spentUsd: sumSpend(records).usd, after: lastPass(records) });
      const reask = async (prompt) => {
        log("plan ledger: the plan or claim cannot stand; asking the harness to fix plan.json or exit.json");
        const state = () => checkoutState(st.checkout, childBase, { all: true });
        const before = await state();
        const ran = asker.usage.length;
        const r = await asker.ask(prompt, "plan-fix");
        records.push(...asker.usage.slice(ran));
        if (r.refused) {
          log(`plan ledger: not asked again (${r.refused === "provider" ? "the provider refused" : r.refused === "outage" ? "the pass before it was cut off by its provider or the network" : `no ${r.refused} left`})`);
          return false;
        }
        changed = planFixChanged(before, await state());
        if (changed) return false;
        reasked = true;
        await io.collect();
        return true;
      };
      const end = await planCheckAtExit(decision, check, entries, asker ? reask : null);
      if (end?.kept?.length) log(keptLine(end.kept));
      // A plan the re-ask made stand states proofs the plan-time check never saw: one no stage here can run is that
      // Question still, asked on the issue with the PR left a draft, never a delivery (proofs.mjs reaskedUnprovable).
      lateUnproved = changed || rebase.mode ? [] : reaskedUnprovable({ reasked, end, plan: planProofsIn(io.files()[PLAN_FILE]), entries: proofEntries, facts });
      if (changed) {
        log(changed);
        Object.assign(decision, { exit: "blocked", reason: changed, cause: "work" });
      } else if (end?.fault && decision.exit !== "blocked") Object.assign(decision, { exit: "blocked", unjudged: false, reason: end.fault, cause: end.fix ? "pendulum" : "work", ...(end.fix ? { fix: end.fix, next: "replan" } : {}) });
      else {
        // A worker's own Block on variables its shell lacked keeps their fix in the Question: an answer sets none of them.
        const secretsFix = decision.missingSecrets ? missingSecretsFix(decision.missingSecrets, inputs.workerSecrets, backend().name === "local" ? "local" : "runner") : null;
        const late = lateQuestion(decision, lateUnproved, facts, secretsFix);
        if (late) {
          log("plan-time Question: the plan the re-ask fixed states an acceptance entry's proof no stage here can run");
          for (const k of ["cause", "fix", "next", "deniedHosts", "missingSecrets", "unprovenEntries", "ownBlock"]) delete decision[k];
          Object.assign(decision, late);
          lateAsked = true;
        }
      }
      // A Block for another cause still writes the ledger; only the late Question leaves it to the next plan.
      if (end && !changed && !lateAsked) planEnd = { ...end, exits };
      if (asker?.usage.length) {
        pending = await workHandover(pending, changed);
        if (pending.refused) Object.assign(decision, { exit: "blocked", reason: pending.refused, cause: "work" });
      }
    }
  }
  await st.postHandover(pending);
  refusedExit(st, decision);
  // The harness's account of what blocked it, posted on the issue.
  await postNote(repo, issue, withFirstNote(io.files()["note.md"], decision.exit === "blocked" ? firstNote : ""), token).catch((e) => log(`note: ${e.message.slice(0, 120)}`));
  // The ledger this exit leaves, on the plan comment as it stands now (the re-ask's plan.md may have updated it).
  let delivers = null;
  const writeNow = async () => {
    await writeLedger(repo, issue, planEnd.ledger, token, await listComments(repo, issue, token));
    return true;
  };
  if (planEnd && (!planEnd.write || (await exitStep(decision, PLAN_LEDGER_FAILED, writeNow)))) {
    const ended = planEnd;
    delivers = ended.delivers;
    const claim = delivers ?? claimOf(ended.exits, st.pr.number);
    const closes = closesWith(ended.ledger, ended.exits, st.pr.number, claim);
    const refoot = async () => {
      st.pr = await publishPr(repo, { branch, base: defaultBranch, issue, prText: null, splitPart: !closes, pr: st.pr }, token);
      log(closes ? `plan: PR #${st.pr.number} delivers the rest of the plan (${claim.join(", ")})` : `plan: PR #${st.pr.number} claims ${claim.join(", ") || "nothing"}; ${ended.ledger ? `item(s) ${leftAfter(ended.ledger, claim).join(", ")} left for a later part` : "no ledger"}`);
    };
    // Each of these exit steps that fails Blocks, tagged with the outage it met, if any (session.mjs exitStep, outageFirst);
    // a Block already keeps its own reason.
    if (decision.exit === "blocked") await refoot().catch((e) => log(`the part's PR footer could not be updated: ${String(e?.message || e).slice(0, 160)}`));
    else await exitStep(decision, "the part's PR footer could not be updated", refoot);
  }
  // Built ahead (#1729): a conflict pass's merge of the default branch, resolved and pushed, is how its commits came
  // onto it. A stage whose branch still starts at its blocker's head delivers nothing for review: its PR stays the
  // draft it is, and the stage ends waiting for its blockers (reconcile.mjs: the send-back that follows their close).
  // The one rule before a PR of this stage is marked ready or labelled for review: its branch, as pushed, holds no
  // head it was built ahead on that the default branch lacks (box.carried, from the commits).
  const stillOn = st.pr ? await outbox.carried() : null;
  if (st.pr && aheadNow === "built" && !stillOn && !stacked && outbox.expected()) await aheadPhase("landed", since && (rebaseDraft || firstDraft) ? "conflict" : "rebase").catch((e) => log(`what the Objective was built on: ${String(e?.message || e).slice(0, 120)}`));
  if (stillOn) await aheadPhase("built").catch((e) => log(`what the Objective was built on: ${String(e?.message || e).slice(0, 120)}`));
  if (endsBuiltAhead({ exit: decision.exit, pr: st.pr, carried: stillOn })) {
    decision.exit = "waiting";
    decision.builtOn = builtOnName(builtOn);
    decision.reason = `built on ${decision.builtOn}'s pull request #${builtOn.pr} at ${stillOn.slice(0, 7)}, before it merged; PR #${st.pr.number} stays a draft until every Blocked-by issue has closed`;
  }
  // Its PR says what it is built on and what it waits for only while that holds (handoff.mjs builtOnPr).
  if (st.pr && builtOn) st.pr = await builtOnPr(repo, st.pr, { issue, record: stillOn ? { ...builtOn, head: stillOn } : null }, token);
  if (decision.exit === "delivered" && st.pr && conflict) {
    // Ready, unvalidated and unlabelled: the dispatcher sends a ready In-review PR that conflicts back to a worker.
    st.pr = await markReady(repo, st.pr, token);
    decision.reason = `PR #${st.pr.number} conflicts with ${defaultBranch} after a sibling merged; the dispatcher sends it back for a rebase`;
    log(decision.reason);
  } else if (decision.exit === "delivered" && st.pr) {
    // Delivered means an open, non-draft PR (Pendulum opens it as a draft until its own validation is green);
    // the review label goes on first, because the App applying it is what fires the review job.
    // The PR's comments, which its records' write reads (session.mjs recordOnPr), are read with the PR.
    const head = await sameMoment(async () => {
      askAhead([() => getPr(repo, st.pr.number, token), () => listComments(repo, st.pr.number, token)]);
      const at = (await observe(repo, outbox, { branch, prNumber: st.pr.number }, token)).pr.head.sha;
      // A head handed off with its checks running is not validated: the review stage waits for them (session.mjs
      // postHandedOff, read back by review.mjs).
      if (at !== outbox.expected()) log(`the PR moved to ${at.slice(0, 7)} after validation, so the review stage validates it`);
      // A person's push taken after validation ended (#1348): its head was never validated, so it gets no marker, and the
      // review stage validates it before its review.
      else if (movedAfter) log(`no validated marker on ${at.slice(0, 7)}: it holds a push Pendulum took after its validation ended; the review stage validates it`);
      else if (validation?.handedOff) await postHandedOff(repo, st.pr.number, issue, at, token);
      else await postValidated(repo, st.pr.number, issue, at, token);
      return at;
    });
    // A send-back's conflict stage (#1315): its head is Pendulum's merge of the default branch into the head it started
    // from, resolved by its conflict pass, with only its fix passes after. Recorded before the review label goes on, so
    // the review is told nothing else was written (session.mjs conflictOnly); unrecorded, that it may have been.
    // Only the head Pendulum pushed: one GitHub shows after someone else's push is not the stage's resolution.
    const resolution = workResolution(rebase, outbox, head);
    if (resolution) await recordResolution(repo, st.pr.number, issue, resolution, token).catch((e) => log(`resolution record: ${String(e?.message || e).slice(0, 120)}; its review is told other work may be in it`));
    else if (rebase.mode && rebase.onto) log(`resolution record: ${head.slice(0, 7)} may hold another push, so its review reads that work too`);
    st.pr = await markReady(repo, st.pr, token);
    // A conflicting PR gets no pull_request runs at all (GitHub cannot build its merge ref), so it may reach
    // rebase mode without a review pass. Reviewed already: the rebased head Pendulum pushed is recorded as mergeable, and
    // it merges once its required checks are green (the dispatcher's next tick). Not yet reviewed: relabel (remove,
    // then add) so the review job fires now.
    // A head the harness made since (a validation fix) goes back to the reviewer, and nothing of it is recorded mergeable.
    let reviewed = !validation?.handedOff && !rebase.onto && head === rebasedTo && outbox.expected() === rebasedTo && (await keepsReview(st.pr));
    // A maintainer's comment no pass has read (a change asked for after the review) has not reached the code: no merge.
    // The review job runs instead (relabel below) and its answer pass applies it. Unreadable comments Block.
    if (rebase.mode && reviewed) {
      await exitStep(decision, "the maintainers' comments could not be read before the merge", async () => {
        const { unread } = await unreadNow(repo, { issue, prNumber: st.pr.number, self: await st.progress.self() }, token);
        if (unread.length) {
          log(`${unread.length} maintainer decision(s) no pass has read; the review job applies them before any merge`);
          reviewed = false;
        }
      });
    }
    if (decision.exit === "delivered" && rebase.mode && reviewed && inputs.autoMerge) {
      await exitStep(decision, "the rebased head could not be recorded for the merge", async () => {
        await recordMergeable(repo, st.pr.number, issue, rebasedTo, token);
        log(`PR #${st.pr.number} rebased onto ${defaultBranch} as ${outbox.expected().slice(0, 7)}; it merges once its required checks are green`);
      });
    }
    // A reviewed rebase keeps its cue. A new review needs a fresh label event.
    if (decision.exit === "delivered") {
      await exitStep(decision, "the review label could not be applied, so no review job would run", () => rebase.mode && reviewed ? addLabels(repo, st.pr.number, [REVIEW_LABEL], token) : askReview(repo, st.pr, token));
    }
  }
  // A provider refused a relayed call for its own budget or credits: a Block names it first.
  if (decision.exit === "blocked" && st.relay) {
    decision.reason = stageBlockReason(decision.reason, st.relay.totals());
    decision.cause = stageBlockCause(decision.cause, st.relay.totals());
  }
  const askedAtPlan = decision.exit === "question" && (!!planNeeds || lateAsked);
  // Recorded with the ask, so the rerun knows which answer is to it (plan-answer.mjs judgedAnswers).
  const askedKeys = [...(needs.repos ?? []), ...[...unprovedList, ...(lateAsked ? lateUnproved : [])].map((u) => askKey(u))];
  if (askedAtPlan && askedKeys.length) await st.progress.planAsked(askedKeys);
  // Hosts the worker's sandbox denied: the backend names the operator's fix (local mode: PENDULUM_LOCAL_DOMAINS). Variables
  // its shell lacked: the opt-in (worker_secrets) and where the value goes on this route.
  const fixes = decision.exit === "blocked" ? [decision.deniedHosts ? backend().sandbox.deniedFix(decision.deniedHosts, process.env, inputs.harness) : null, decision.missingSecrets ? missingSecretsFix(decision.missingSecrets, inputs.workerSecrets, backend().name === "local" ? "local" : "runner") : null].filter(Boolean) : [];
  const fix = fixes.length ? fixes.join(" ") : (decision.fix ?? null);
  // A red that is the default branch's (#727): the PR goes ready and In review, unlabelled, with the wait recorded on it,
  // and the stage ends `waiting`; the dispatcher puts the review label on once the jobs pass on the default branch's head.
  // A wait that cannot be recorded Blocks, as Pendulum's or the outage's it met, never the work's (base-wait.mjs baseWaitBlock).
  if (decision.exit === "waiting" && decision.builtOn) {
    log(decision.reason);
    await finish("waiting", decision.reason, null, null, { event: BLOCKER_EVENT, on: decision.builtOn }, delivers);
    return;
  }
  if (decision.exit === "waiting") {
    const end = await baseWaitEnd({ repo, issue, pr: st.pr, head: outbox.expected() || st.pr.head.sha, wait: decision.baseWait, work: true, token: token.token });
    if (end.ok) {
      const reason = `${decision.reason}; waiting for ${baseWaitFor(decision.baseWait)}`;
      log(`${reason}; the review starts when the dispatcher puts the review label on`);
      await finish("waiting", reason, null, null, { event: "base", on: `${decision.baseWait.jobs.join(", ")} on ${decision.baseWait.branch}` }, delivers);
      return;
    }
    log(`${end.why}; Blocking instead`);
    baseWaitBlock(decision, end);
  }
  // A Block that came from an outage (an exit step that met it) ends the stage on that outage instead (session.mjs
  // outageFirst, outageExit); any other Block stands.
  outageFirst(decision);
  const applied = await applyWork({ pr: st.pr, exit: decision.exit, reason: decision.reason, question: decision.question ?? "", detail: decision.exit === "blocked" ? validation?.lastOutput : "", stage: "work", askOnIssue: askedAtPlan || decision.whole === true, whole: decision.whole === true, fix, cause: decision.cause, commands: blockCommands(decision, inputs), unjudged: decision.unjudged === true, next: decision.next ?? null, delivers });
  await finish(applied?.exit ?? decision.exit, applied?.exit === decision.exit ? decision.reason : (applied?.reason ?? decision.reason));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`[pendulum] worker failed: ${e.message}\n`);
    process.exit(1);
  });
}
