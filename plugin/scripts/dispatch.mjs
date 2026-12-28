#!/usr/bin/env node
// Pendulum dispatcher: the one piece of scheduling logic.
//   node scripts/dispatch.mjs --repo OWNER/NAME [--issue N] [--json] [--dry-run]
// With the App token (PENDULUM_APP_TOKEN, or app_id + app_private_key to mint one):
// list open issues labelled pendulum:objective; drop those blocked by an open issue
// (GitHub's issue dependencies only; relations it cannot read keep the issue
// unpicked); drop Running, Blocked, Question and In review
// (Project card Status, falling back to the pendulum:* labels the worker also sets);
// order them (logic.mjs stageOrder: P0, work under way, new work); cap at max_concurrent minus running; start
// nothing when today's spend (usage artifacts uploaded today) has reached
// daily_usd. In-review PRs merge, update and go back for their rebase in the
// merge order (lib/overlap.mjs).
// Prints the matrix JSON and writes it to $GITHUB_OUTPUT as `issues`.
// First: a sealed start's credentials, from their pipe into this process's memory (lib/sealed-env.mjs).
import "./lib/sealed-env.mjs";
import { pathToFileURL } from "node:url";
import { mintInstallationToken } from "./lib/app-token.mjs";
import { imageOwedNow } from "./lib/image.mjs";
import { CHECKS_APPEAR_MS, ownHeadPrs, activePendulumJobs, addLabels, blockedByRelations, blockedByRelationsAll, checksOn, closedPrsUpdatedSince, queueCheckTimeout, downloadArtifactResult, findPr, boardRead, findProject, getIssue, getRepo, getPrSettled, hasMergeQueue, openPrStates, strictUpToDate, labelRemovedAt, labeledBy, listComments, prComment, listIssuesByLabel, localSpendToday, actionsRun, runJobs, transientError, objectiveLabeledAt, primeWriters, projectStatuses, recentlyClosedByLabel, removeLabel, repoOf, githubNow, setCardStatus, requiredCheckSpecs, requiredChecks, rest, upsertComment } from "./lib/github.mjs";
import { PENDULUM_VERSION, log, mask, parseArgs, resolveInputs, setOutput } from "./lib/inputs.mjs";
import { commandsDigest } from "./lib/commands-resume.mjs";
import { clockText, repositoryZone, whenText } from "./lib/clock.mjs";
import { afterLabelsOf, unusedAfterLabels, waitingWrites } from "./lib/waiting-note.mjs";
import { closedParentLines, wholeStands } from "./lib/project-review.mjs";
import { sanitize } from "./lib/handoff.mjs";
import { closedMark, closedNote, compareDue, compareIn, homesStand, stagePaused, dropBlocker, ownBlockerMark, ownBlockerNote, ownBlockers, projectHolds, saidAtOf } from "./lib/project.mjs";
import { groupJudges, groupIn, groupMark, groupNote, linkedSets } from "./lib/project-group.mjs";
import { listLocks, lockBase, sweepLocks } from "./lib/lock.mjs";
import { writeSandboxRecord } from "./launch.mjs";
import { NO_ROOM, acceptanceEntries, issueRepo, personAnswer, openChildrenOf, waitsBeside, WAKE_EVENT, protectedPaths, crossWakes, branchIssue, resumeReason, DAILY_CAP, UNDECIDED, dailyCapWake, KEEP_LAUNCHES, queueHungMs, NOT_READY_STATUSES, RETRY_WAKE_MS, LAUNCH_JOB_MS, REVIEW_LABEL, launchJobState, lostLaunch, pendingMarkers, runGone, SWEEP_WAKE_KINDS, WAKE_SLACK_MS, wakeKinds, checksResume, closedCardTidies, DONE_WINDOW_HOURS, doneRecord, doneTidies, launchedSince, marker, missedAnswer, noBlockersCounted, openBlockersOf, questionFormOf, nextUtcMidnight, nextWake, parseWake, pooled, quotaWaiting, rateLimitDeadlines, rateLimitRetryAt, wakeKindText, sandboxRecord, isSelf, selectReady, selfLogin, trustedAuthor, setSelf, stageHolds, startRanks, stageOrder, startRetryAt, staleDecision, transientHold, refusalStreakAt, relationFacts, restartedAt, vendorEvidence, spendText, stopwatch, timingLine } from "./lib/logic.mjs";
import { addBilling } from "./lib/usage.mjs";
import { holdSteps } from "./lib/cap-hold.mjs";
import { LOCAL_LABEL, adoptLocal, hasLocalLabel } from "./lib/local.mjs";
import { FINISH_RETRY_MS, lateThreadCard, changesByBranch, lateThreadPrs, objectiveRecords, ownCard, pendulumOwn, postFinishCard } from "./lib/finish-card.mjs";
import { drive } from "./lib/steps.mjs";
import { waitOf, waitState } from "./lib/third-party-review.mjs";
import { redIssuesCited } from "./lib/red-hold.mjs";
import { closeRedFix, isRedFix, redFixBegun, redFixMoot, tendRedFixes } from "./lib/red-fix.mjs";
import { adoptBaseWait, baseChecks, baseWaitState, orderWaitOf, resumeBaseWait } from "./lib/base-wait.mjs";
import { endUpdates } from "./lib/updates.mjs";
import { applyExit, askDroppedReview, reviewDropped, checkHungMs, hangsOn, hungChecks, objectiveDecisions, queueBoundMs, queueEntryState, queueTimeoutMin, rebaseMarkers, sayBlock, sayQuestion } from "./lib/session.mjs";
import { backend } from "./lib/backend.mjs";
import { draftStatus, showStatus, showsActive, statusOwed, tidyActive } from "./lib/active.mjs";
import { BLOCKER_EVENT, builtOnName, writeAhead } from "./lib/ahead.mjs";
import { aheadStart, blockerUnfinished, builtOnCandidate } from "./lib/ahead-start.mjs";
import { waitingLabels } from "./lib/issue-meta.mjs";
import { STOP_LABELS, announceStarts, endDrive, objectiveOfPr, orderGate, orderReleases, orderSiblings, orderWaitOn, prFinder, siblingTrials, tendedHere } from "./lib/overlap.mjs";
import { accountPin, routeAccounts, routeTwoLine } from "./lib/accounts.mjs";
import { accountWaitResume } from "./lib/account-wait.mjs";
import { startsOf } from "./lib/objective-trust.mjs";
import { latestDraftEvent, resumeHow } from "./lib/activation.mjs";
import { act, backToReview, bookClosingMerge, leasesItself, ordered, reviewBackIO, reviewBackSteps } from "./lib/act.mjs";
import { LEASE_PAUSE_MS, PROJECTION, STATE_LABELS, blockUnsaid, questionUnsaid, blockedOf, recordAuthor, checksWaitOf, columnOn, shownState, checksWaitResume, exitedInStint, exitsOf, holderRun, keptTimeline, keptStamp, tickGiven, lazyLease, ownResume, prFact, prStatus, project as project_, readFacts, reconcile, releaseLease, self, stageRuns, stintOf, stoppedInReview, takeLease, withLease, writeExit, followedOf } from "./lib/reconcile.mjs";
import { DRAFT_LABEL, DRAFT_ACTIVATION_REFUSED, RESTART_LABEL, STOP_GRACE_MS, applyStop, draftActivationHold, goNoted, goTrust, labelTrust, pendulumEvent, refusedMarker, requeuedIn, restartObjective, stopCause } from "./lib/stop.mjs";
import { RATE_LIMIT_SPENT, githubOrigin, limitsSince, quotaKey, spentMeetings, spentUntil } from "./lib/network.mjs";
import { openAnswerCheck, screenAnswer } from "./lib/answer-check.mjs";
import { RELAUNCH_MAX, commentsOf, endedNotLost, jobEndedInStint, needsWorkStep, notLostBlock, outageBlockOf, outageRelaunchable, outageSince, personStart, relaunchCapped, relaunchDecision, relaunchSlot, relaunchUsedBlock, relaunchedNote, setupAgain, relaunchRecordOf, relaunchRun, stintKey, stintReads, stintWorkJob, stintWorkStep, timelineOf, writeRelaunchRecord, reviewLost } from "./lib/relaunch.mjs";
import { openEditCheck } from "./lib/edit-check.mjs";
import { openCommentCheck } from "./lib/comment-check.mjs";
import { flushDecisionSpend } from "./lib/decision-spend.mjs";

/** How long a picked Objective, or a labelled PR, may wait for its launch job before the sweep names it again. */
const RELAUNCH_GRACE_MS = 3 * 60_000;

export async function appToken(inputs) {
  if (inputs.appToken) return inputs.appToken;
  const repo = repoOf(inputs.repo);
  const minted = await mintInstallationToken({ appId: inputs.appId, privateKey: inputs.appPrivateKey, owner: repo.owner, repo: repo.name });
  mask(minted.token);
  // Pendulum's own login is the App's bot, from the App's own record (logic.mjs isSelf).
  if (minted.appSlug) setSelf(`${minted.appSlug}[bot]`);
  return minted.token;
}

/**
 * Wake the dispatcher of each Objective in another repository that issue `number` of `repo` blocked (#1502): GitHub's
 * `dependencies/blocking` list read with `reads`, the wakes crossWakes picks, and for each one a `repository_dispatch`
 * of WAKE_EVENT naming it, sent with the token `mint` gives for its repository (`{owner, name, full}` to a minted
 * `{token}`). Called by the cross-wake job on any issue closing, on every route (crossWake). A repository on Actions runs that
 * Objective's tick at once; one on the local route, or without the App, takes no event. Every failure (no App key here, the App not installed there, a refusal) is one log line and no
 * more: the schedule stays the backstop. Returns the wakes sent, as `owner/name#n`.
 */
export async function wakeBlocked(repo, number, { reads, objectiveLabel, mint }) {
  let items;
  try {
    items = await rest(`repos/${repo.full}/issues/${number}/dependencies/blocking?per_page=100`, { ...reads, paginate: true });
  } catch (e) {
    log(`  #${number} closed: the issues it blocks could not be read (${String(e?.message || e).slice(0, 120)}); other repositories' Objectives wake on their own schedule`);
    return [];
  }
  const byRepo = new Map();
  for (const w of crossWakes(Array.isArray(items) ? items : [], { here: repo.full, objectiveLabel })) byRepo.set(w.repo, [...(byRepo.get(w.repo) || []), w.issue]);
  const sent = [];
  for (const [full, issues] of byRepo) {
    const names = issues.map((n) => `${full}#${n}`).join(", ");
    if (!mint) {
      log(`  #${number} closed: ${names} not woken (this workflow has no PENDULUM_APP_ID and PENDULUM_APP_PRIVATE_KEY secrets to mint its token; doctor's wake secrets row names the fix); its schedule picks it up`);
      continue;
    }
    let token;
    try {
      token = (await mint(repoOf(full))).token;
    } catch (e) {
      log(`  #${number} closed: ${names} not woken (no App token for ${full}: ${String(e?.message || e).slice(0, 120)}); its schedule picks it up`);
      continue;
    }
    for (const n of issues) {
      await rest(`repos/${full}/dispatches`, { token, method: "POST", body: { event_type: WAKE_EVENT, client_payload: { issue: n } } }).then(
        () => {
          sent.push(`${full}#${n}`);
          log(`  #${number} closed: woke ${full}#${n}`);
        },
        (e) => log(`  #${number} closed: ${full}#${n} not woken (${String(e?.message || e).slice(0, 120)}); its schedule picks it up`),
      );
    }
  }
  return sent;
}

/** At most this many blocked-by relation reads at once (GitHub's secondary rate limit counts concurrent requests). */
export const RELATION_READS = 6;

/** What a person does about a pendulum:local Objective no loop came back to for the claim pause (claim_pause_hours). */
const SERVE_FIX = "start `pendulum serve` on the machine that runs it, then resume";

/**
 * When an In-review Objective's owed review began to wait (reviewLapsed): the later of its `entered` In review and the
 * PR's last review label (`owed`), or the third-party wait record's last write (`waited`, third-party-review.mjs waitOf)
 * in its place. Null when a review label applied since that write took the wait up, so none is owed.
 */
/**
 * The wait an unlabelled In review Objective's review is owed from (reviewLapsed): its third-party wait record
 * (third-party-review.mjs waitOf), else its review stage's wait on its head's checks (reconcile.mjs checksWaitOf) as
 * `{updatedAt}`, the time that wait was written; null when it has neither.
 */
export const owedWait = ({ thirdParty, checks }) => thirdParty ?? (checks?.at != null ? { updatedAt: checks.at } : null);

export function reviewOwedSince({ entered, waited, owed }) {
  if (waited && owed && Date.parse(owed) >= waited.updatedAt) return null;
  const from = waited ? new Date(waited.updatedAt).toISOString() : owed;
  return from && Date.parse(from) > Date.parse(entered) ? from : entered;
}

/**
 * Whether an Objective's projection already shows `state`: exactly its state label among `labels` (none for a state
 * that has none) and, when it has a card on the board (`card`: the column it shows), that card in the state's column
 * on `board` (reconcile.mjs columnOn).
 */
export function drawn({ labels, card = null, state, board = null }) {
  const want = PROJECTION[state];
  const shown = (labels || []).filter((l) => STATE_LABELS.includes(l));
  if (shown.length !== (want.label ? 1 : 0) || (want.label && shown[0] !== want.label)) return false;
  return card == null || card === columnOn(state, board);
}

/**
 * The Block of an Objective whose stage or review nothing came back to, as `{reason, cause}`: `what` it waited in
 * ("Running", "In review"). An owed review no local loop ran for the pause is a setup gap that names serve; a runner
 * job's loss is `lostEnd`'s (relaunch.mjs notLostBlock).
 */
export function waitBlock({ what, pauseText, lostEnd = null }) {
  if (what === "Running") return { reason: lostEnd.reason, cause: lostEnd.cause };
  return { reason: `in review with no local loop running its review for over ${pauseText}; ${SERVE_FIX}`, cause: "setup" };
}

/**
 * Why a Queued Objective on the cloud sandbox is not picked this tick, from its record `read` (`{record}`; null when its comments could not be read), at `now`
 * (ms): `{reason}` when the read failed (whether the vendor's quota still holds it is unknown), `{reason, due}` (the
 * quota wake) while the vendor's quota refusal its last start recorded holds; null to pick as usual.
 */
export function sandboxDeferral(read, now) {
  if (!read) return { reason: "its sandbox record could not be read; read again next tick" };
  if (!quotaWaiting(read.record, now)) return null;
  return { reason: `the sandbox vendor's quota refused its last start; next try after ${clockText(read.record.quota.retryAt)}`, due: Date.parse(read.record.quota.retryAt) };
}

/** When a stage that holds its sandbox within a lease frees the Objective, if it dies silently: its lease's end; else null. */
export const leaseWake = (record) => (record?.state === "running" && record.leaseUntil ? Date.parse(record.leaseUntil) + WAKE_SLACK_MS : null);

/**
 * Whether a local loop where no Action runs (`adopt`, local.mjs actionState) takes an Objective without pendulum:local
 * (#455): a Queued one, never on a tick that `named` one issue.
 */
export const adoptableBy = (issue, { adopt, named, state }) => adopt && !named && !hasLocalLabel(issue) && state === "Queued";

/**
 * What the dispatch does with a local loop's stop (localStopped: its stage there ended with a Question or a Block),
 * from the listing: "release" when the issue left the Objectives (`listed` false) or was reset or answered this tick
 * (`cleared`); "read" when the listing shows it `Queued` (a listing older than the stop's labels: released only when a
 * fresh read agrees, else held); null in any other state, which keeps it.
 */
/**
 * Whether a review is owed with nothing holding it (#730): reconcile says start review, the PR is open and ready, the
 * Objective is not a local loop's and it has no lease. With no live review job it never began, judged from its cue
 * (relaunch.mjs reviewLost). Not a PR parked on its checks with no review label (#908): the checks pass puts the label
 * back when that wait is over, and the review is owed from then.
 */
export const reviewUnbegun = ({ facts, decision }) => !facts.lease && !facts.issue.local && facts.pr?.state === "open" && !facts.pr.draft && decision.action === "start review" && !(decision.resumes === "checks" && !facts.pr.review);

/** Whether a review holds the Objective under a live lease on the runners or a sandbox: its job's state says at once whether it is lost. */
/**
 * Whether an early judgement (a live lease whose holder's job GitHub shows ended) goes on to judge the `stage` ("work",
 * "review") stint of `lease` lost, from the Objective's facts read again (`fresh`): the same holder's lease from the
 * same start, readable, and no exit record of that stage written in the stint (reconcile.mjs exitedInStint). A stage
 * that wrote its end and kept its lease (its record did not read back) is never relaunched: its lease expires and the
 * records decide.
 */
export const stintUnended = (fresh, lease, stage) => {
  const now = fresh?.facts?.lease;
  return !!now && !now.unread && now.holder === lease.holder && now.since === lease.since && !exitedInStint(fresh.facts.exits, { stage, since: lease.since });
};

export const reviewLeased = ({ facts }) => !!facts.lease && !facts.lease.unread && facts.lease.live && facts.lease.route !== "local" && ["review", "start review"].includes(facts.lease.action) && facts.pr?.state === "open" && !facts.pr.draft;

/** The closed Objectives whose `finished` record this process has read or written, by repository, issue and close: the Done pass reads those no more. */
const finishedSeen = new Set();

/** The closed Objectives (closeKey) whose finish card this process found nothing late on, by when their pull requests had last changed then. */
const lateChecked = new Map();
const closeKey = (repo, c) => `${repo.full}#${c.number}@${c.closed_at}`;

export const stopStep = ({ listed, cleared, state }) => (!listed || cleared ? "release" : state === "Queued" ? "read" : null);

/**
 * Pendulum's note that a go `r` (requeuedIn's `refused`, a pick's start) was not taken: `line` for the log, `body` for
 * the comment. `label`: the Objective label; `stays`: the state the Objective keeps (`Queued`: a start, else a re-apply);
 * `issue` and `repo` (`OWNER/NAME`): the Objective, whose resume the note names.
 */
export function refusalNote(r, { label, stays, issue, repo = null }) {
  const who = r.actor?.login || "someone";
  const what = r.draft ? `\`${DRAFT_LABEL}\` taken off` : `\`${label}\` ${stays === "Queued" ? "applied" : "re-applied"}`;
  return {
    line: `${what} by ${who}, who cannot push and is no maintainer the workflow names: not taken`,
    body: `Pendulum: ${what} by ${who} was not taken, so the Objective stays ${stays}${stays === "Queued" ? " and does not run" : ""}. Someone who can push to this repository, or a maintainer the workflow names, can ${stays === "Queued" ? `start it: add \`${DRAFT_LABEL}\` if it is missing, then remove it` : `resume it: ${resumeHow(issue, repo)}`}.`,
  };
}

/**
 * Whether the Action's recovery of Question `n` (a person's go at `goAt`) waits for its review job (no sandbox): from
 * the live jobs (`jobs`: `{review}` by Objective, or `{failed}`) at `now` (GitHub's clock). "unread": the jobs could not
 * be read, waited out for STOP_GRACE_MS from the go; "unread-past": still unread past that, so the go is taken;
 * "review": a review job of it runs, requeued once it ends; null: taken now.
 */
export function requeueWait({ jobs, n, goAt, now }) {
  if (jobs.failed) return !goAt || now - Date.parse(goAt) >= STOP_GRACE_MS ? "unread-past" : "unread";
  return jobs.review.has(n) ? "review" : null;
}

/**
 * The dispatcher's answered pass on one Objective in `state` (see the pass in dispatch), as steps (steps.mjs): `held`, a
 * stage of it this local loop runs, decides first, with no read. Steps: `{read: "asked"}` (its last pendulum:question
 * label's time), `{read: "pr"}` (its open PR), `{read: "comments"}` (its issue's, read once, and only when needed),
 * `{read: "decisions", prNumber}` (session.mjs objectiveDecisions). A failed PR read is no PR on the sandbox route and
 * unread elsewhere; a failed decisions read is none. Returns null (no answer to screen), `{retry: what}`, `{due: at}`
 * (an answer still in its launch's grace, sandbox route) or `{asked, comments, decisions}`: the answer to screen.
 */
export function* answerSteps({ issue, state, held = false, sandbox = false, now = Date.now() }) {
  if (state !== "Question" || held) return null;
  let asked;
  try {
    asked = yield { read: "asked" };
  } catch {
    asked = null;
  }
  if (!asked) return null;
  // A Question its PR asks must not go back to work on a comment alone.
  let pr;
  try {
    pr = yield { read: "pr" };
  } catch {
    pr = sandbox ? null : undefined;
  }
  if (pr === undefined) return { retry: "PR" };
  function* commentsRead() {
    try {
      return yield { read: "comments" };
    } catch {
      return null;
    }
  }
  let comments = null;
  if (!sandbox && pr) {
    comments = yield* commentsRead();
    if (!comments) return { retry: "comments" };
    if (questionFormOf(comments, { issue, since: asked }) !== "issue") return null;
  }
  let decisions;
  try {
    decisions = yield { read: "decisions", prNumber: pr?.number ?? null };
  } catch {
    decisions = [];
  }
  const graceMs = sandbox ? RELAUNCH_GRACE_MS : 0;
  if (!missedAnswer(decisions, { questionSince: asked, now, graceMs })) {
    // An answer younger than the grace: its own launch is due first; the sweep's turn comes after.
    const answer = sandbox && decisions.find((d) => Date.parse(d.created_at ?? d.at) > Date.parse(asked));
    return answer ? { due: Date.parse(answer.created_at ?? answer.at) + RELAUNCH_GRACE_MS + 1000 } : null;
  }
  comments ??= yield* commentsRead();
  if (!comments) return { retry: "comments" };
  return { asked, comments, decisions };
}

/**
 * Today's spend (UTC day) against daily_usd: the spend lines every stage, on every route, writes in its progress
 * comment from its start (backend.mjs spendInProgress), its dollars so far and its runs not yet reported, read in one
 * paged comment read (#909: no usage artifact is downloaded; each one's record is marked as counted there, and a stage
 * killed before its result.json still has its last line, its open runs unknown). `spentToday` is the known dollars,
 * which daily_usd compares; `unknownToday` the runs of unknown cost among them (usage.mjs UNKNOWN_WHY), shown beside it
 * and never counted as dollars, so the day can pass daily_usd by spend that was never reported. A failed read counts as
 * the cap reached (Infinity), so nothing starts on a sum Pendulum could not make.
 */
export async function todaysSpend(repo, inputs, { token, authors = null, fallback = null, now = new Date(), cache = null }) {
  let usageError = null;
  let local = { usd: 0, unknown: 0 };
  const dateIso = now.toISOString().slice(0, 10);
  try {
    local = await localSpendToday(repo, { dateIso, token, cache, authors }).catch((e) => (fallback ? localSpendToday(repo, { dateIso, token: fallback.token, cache }) : Promise.reject(e)));
  } catch (e) {
    usageError = e.message.slice(0, 200);
    log(`today's spend could not be read (${e.message.slice(0, 120)}); treating daily_usd as reached`);
  }
  return { ...daySpend(local, usageError), usageError };
}

/**
 * The day's total as daily_usd compares it (todaysSpend), from the spend lines' sum (`local`, github.mjs localSpendOf):
 * a failed read (`usageError`) is the cap reached.
 */
export function daySpend(local, usageError = null) {
  // The known dollars by what they are (usage.mjs BILLING): said beside the day's figure, which daily_usd compares whole.
  return { spentToday: usageError ? Number.POSITIVE_INFINITY : local.usd, unknownToday: usageError ? 0 : local.unknown, billingToday: usageError ? {} : addBilling(local.byBilling) };
}

/**
 * A tick's spend as its result reports it, from the spend read (todaysSpend: daySpend's fields and `usageError`) and
 * nothing else: an unread day reports no figure.
 */
export function spendFields({ spentToday, unknownToday, billingToday, usageError = null }) {
  return { spentToday: usageError ? null : spentToday, unknownToday: usageError ? 0 : unknownToday, billingToday: usageError ? {} : billingToday, usageError };
}

/** Why a tick starts nothing while GitHub's rate limit refuses its token (a spent quota or a secondary limit; asked again at `resetAt`, ms). */
const rateLimitLine = (resetAt) => `GitHub's API rate limit asks to wait until ${whenText(resetAt)}; no new stage starts until then`;

/** The quota a tick's REST reads go against (network.mjs quotaKey): REST's core for `token`, never GraphQL's. */
export const restQuota = (token, origin = githubOrigin()) => quotaKey(`${origin}/repos`, token);

/** The quotas a tick's calls with `tokens` go against: each token's REST core and GraphQL (network.mjs quotaKey). */
const tickQuotas = (tokens, origin = githubOrigin()) => tokens.filter(Boolean).flatMap((t) => [restQuota(t, origin), quotaKey(`${origin}/graphql`, t)]);

/**
 * The rate limit a tick's refused reads wait for, `{at, asked}`, or null when it met none: the earliest of what its
 * tokens' quotas (tickQuotas) met since its mark `since` (network.mjs spentMeetings), though a later read with the same
 * token was answered or the time has passed since (limitsSince), and of their REST quotas held spent from before it,
 * which a process that gave up on one no longer sends to. `asked`: GitHub gave that time; false when it named none.
 */
export function tickLimit(since, tokens) {
  const met = [...limitsSince(since, tickQuotas(tokens)), ...tokens.filter(Boolean).map((t) => ({ resetAt: spentUntil(restQuota(t)), asked: true }))].filter((m) => Number.isFinite(m.resetAt));
  const first = met.reduce((a, b) => (a && a.resetAt <= b.resetAt ? a : b), null);
  return first && { at: first.resetAt, asked: first.asked };
}

/**
 * Until when (ms) a tick starts nothing, or null: the time still ahead its token's REST quota was refused with since the
 * tick's mark `since`, answered since or not (limitsSince), or is held spent until from before it. Its GraphQL quota
 * alone holds nothing.
 */
export function tickHoldUntil(since, token, now = Date.now()) {
  const at = [...limitsSince(since, [restQuota(token)]).map((m) => m.resetAt), spentUntil(restQuota(token))].filter((t) => Number.isFinite(t) && t > now);
  return at.length ? Math.max(...at) : null;
}

/**
 * A tick's picks while its token's REST quota is spent until `spentAt` (ms; null when it is not): every pick is skipped
 * with rateLimitLine, since the new stages' first reads would meet it too. Changes `picked` in place; returns the reason,
 * or null when nothing was held.
 */
export function quotaHold(picked, spentAt) {
  if (!spentAt || !picked.ready.length) return null;
  const why = rateLimitLine(spentAt);
  picked.skipped = [...picked.skipped, ...picked.ready.map((n) => ({ number: n, reason: why }))];
  picked.ready = [];
  picked.reason = why;
  return why;
}

/** Whether a dispatcher run on this event may build an owed image: never a pull request's or a review's (pull_request*), whose run reads the workflow from the PR. */
export const imageTickEvent = (eventName) => !String(eventName || "").startsWith("pull_request");

/** Whether two account labels (`labels`) hold an Objective Queued: only off local mode, with `accounts` (PENDULUM_ACCOUNTS) declared (#267). */
export const twoAccountsHold = (labels, { accounts, local }) => !local && routeAccounts(accounts).declared && !!accountPin(labels).two;
/** Whether an Objective carries two account labels on GitHub Actions or the cloud sandbox with accounts declared (#267). */
const twoAccounts = (issue) => twoAccountsHold(issue.labels, { accounts: process.env.PENDULUM_ACCOUNTS, local: backend().name === "local" });
/** A tick that named one issue it does not dispatch (a draft, no Objective): every list main() reports, empty. */
/**
 * An In-review Objective's reads made before the settle loop (#911): taken only while no PR of this tick has merged
 * (`landed`), since a merge moves the default branch that a rebase marker's verdict and a PR's state were read against.
 */
export const prefetched = (pre, n, landed) => (landed.length ? null : (pre.get(n) ?? null));

const nothingDispatched = () => ({ ready: [], skipped: [], held: [], running: 0, spentToday: 0, unknownToday: 0, relaunch: [], relaunched: [], relaunchesUsed: [], reset: [], answered: [], released: [], done: [], finished: [], stopped: [], restarted: [], vanished: [], paused: [], unclaimed: [], sentBack: [], sendBacks: {}, orderHeld: [], thirdPartyResumed: [], accountResumed: [], checksResumed: [], reviewResumed: [], landed: [], closed: [], nextParts: [], merged: [], updated: [], queueWatch: [], deadlines: [], unrouted: [], unmarked: [], relationSource: null, project: null, queue: null });

/**
 * Whether a stale PR's send-back decision (logic.mjs staleDecision) is held this tick: "accounts" when it would go back
 * for a rebase with two account labels on these routes (`twoAccounts`, #267: no work stage could start on it, so nothing
 * is sent back to one; a GitHub update of the branch runs no stage and goes ahead), "retry" when the send-backs could not
 * be counted (session.mjs rebaseMarkers `unread`): no update, send-back or Block this tick, so no old marker counts as
 * new; else null, and the decision goes ahead.
 */
export function sendBackStep({ decision, unread, twoAccounts }) {
  if (decision === "rebase" && twoAccounts) return "accounts";
  return unread && decision !== "ignore" ? "retry" : null;
}

/**
 * Whether an Action's review job may be running on `pr`, a conflicting PR still labelled for its review (`reviewing`), so
 * the live jobs are read before it is sent back. A local loop's review holds the Objective's lease instead.
 */
export const jobMayReview = ({ issue, pr, reviewing }) => reviewing && pr?.mergeable_state === "dirty" && !hasLocalLabel(issue);

/**
 * The stages a tick starts, in order (logic.mjs stageOrder), each `{issue, kind, ...its rank}`: the PRs sent back to
 * rebase (`sentBack`) and the other `ready` Objectives, by `ranks` (logic.mjs startRanks).
 */
export const startOrder = ({ sentBack, ready, ranks }) => stageOrder([...sentBack.map((n) => [n, "rebase"]), ...ready.filter((n) => !sentBack.includes(n)).map((n) => [n, "work"])].map(([issue, kind]) => ({ issue, kind, ...ranks.get(issue) })));

/**
 * A tick's picks cut to the `room` there is (max_concurrent's, this machine's): the rest are skipped with `why`, coded
 * NO_ROOM. Changes `picked` in place.
 */
export function roomHold(picked, room, why) {
  const cut = picked.ready.slice(Math.max(0, room));
  if (!cut.length) return;
  picked.ready = picked.ready.slice(0, Math.max(0, room));
  picked.skipped = [...picked.skipped, ...cut.map((n) => ({ number: n, reason: why, code: NO_ROOM }))];
  picked.reason = picked.reason || why;
}

/**
 * The starts a tick held, each `{number, reason}` of its `skipped`: every Queued Objective with no open blocker, and
 * every pick there was no room for (NO_ROOM), a rebase's included. serve's tick line names each, so none waits
 * unsaid (local.mjs heldLines); a Waiting one's own label and comment say what it waits for.
 */
export function heldStarts(skipped, { issues, statuses }) {
  const free = new Set(issues.filter((i) => statuses[i.number] === "Queued" && !openBlockersOf(i).count).map((i) => i.number));
  return skipped.filter((s) => s.code === NO_ROOM || free.has(s.number)).map(({ number, reason }) => ({ number, reason }));
}

/**
 * Whether an unlabelled PR's comments, unread this tick (`unread`), hold it: with third-party reviewers named (`named`)
 * it may be waiting for one (third-party-review.mjs waitState), so nothing else runs on it this tick. A PR under review
 * (`reviewing`) is its stage's.
 */
export const waitReadHold = ({ unread, reviewing, named }) => !!unread && !reviewing && !!named?.length;

/**
 * The listed Objectives (`listed`) split on Draft (stop.mjs stopCause "draft"): `drafts`, their numbers, run on no route
 * whether the Objective `label` is on them or not; `issues`, the rest, which every pass reads; and `draftSkips`, each
 * draft the route takes (`routes`, the backend's trigger), or only the one named by hand (`named`), with why it is not
 * run. A draft stays in the listing's open numbers, so what it blocks stays blocked.
 */
export function draftSplit(listed, label, { named = null, routes }) {
  const drafts = listed.filter((i) => stopCause(i, label) === "draft").map((i) => i.number);
  const issues = listed.filter((i) => !drafts.includes(i.number));
  const draftSkips = listed.filter((i) => drafts.includes(i.number) && (!named || i.number === named) && routes(i)).map(({ number: n }) => ({ number: n, reason: `a draft (${DRAFT_LABEL}): never run; starting it takes the label off` }));
  return { drafts, issues, draftSkips };
}

/** Whether a restart applied at `since` still waits for a stage that may run: until STOP_GRACE_MS, then it is taken for gone. */
export const restartWaits = (since, now) => now - Date.parse(since) < STOP_GRACE_MS;

/** Pendulum's note on Objective `n` that a restart label (`ev`, its labeled event) by someone who may not restart was ignored: `{key, body}`. */
export const restartRefusedNote = (n, ev) => ({
  key: marker(n, "restart-refused", String(ev?.at || "").replace(/[^0-9TZ]/g, "")),
  body: `Pendulum: \`${RESTART_LABEL}\` applied by ${ev?.actor?.login || "someone"} was ignored: only someone who can push to this repository, or a maintainer the workflow names, can restart an Objective.`,
});

/**
 * Pendulum's note that GitHub refused a step of a restart (`ev`, its labeled event) with `e` and it is not finished:
 * `{key, body}`; null when the failure passes by itself (transientError) or `comments`, the issue's, hold the note already.
 */
export function restartStuckNote(n, ev, e, { comments = [], notify = null } = {}) {
  const { key } = restartRefusedNote(n, ev);
  if (transientError(e) || comments.some((c) => recordAuthor(c) && (c.body || "").startsWith(key))) return null;
  const body = `${notify ? `@${notify} ` : ""}Pendulum cannot finish the restart of this Objective: ${String(e?.message || e).slice(0, 300)}. Nothing starts until it is finished. Leave \`${RESTART_LABEL}\` on and let Pendulum's token do what was refused: the next tick then finishes the restart.`;
  return { key, body };
}

/**
 * Why a pick of Objective `n` does not start (its latest start, objective-trust.mjs startsOf, on its timeline
 * `events`, null when unread), or null: it starts. As steps (steps.mjs): `{retry: what}` (a retry is due), `{trust:
 * start}` (stop.mjs goTrust's check of the start's actor: true, false or "unread"), `{refuse: go}` (Pendulum's one note
 * on a refused go). A Draft removal not yet on the timeline, or one with no Objective activation after it, waits; a
 * restart strictly later than the start (or in the same second, unless the start is a Draft release) stands for it.
 * Pendulum's own start is a go for the fix Objective it files (red-fix.mjs) and for nothing else.
 */
export function* startSteps(n, events, { label, issue }) {
  if (!events) {
    yield { retry: `#${n}'s timeline` };
    return "who started it is unread (its timeline); next tick";
  }
  const draft = latestDraftEvent(events);
  if (draft?.event === "labeled") {
    yield { retry: `#${n}'s Draft removal` };
    return "Draft removal is not yet visible on its timeline; next tick";
  }
  const start = startsOf(events, label, issue)[0];
  if (draft && (!start || Date.parse(start.created_at) < Date.parse(draft.created_at))) {
    yield { retry: `#${n}'s Draft activation` };
    return "its Draft removal has no matching Objective activation; next tick";
  }
  if (!start) return null;
  // A Draft release can be superseded by a restart only when the restart is strictly later (stop.mjs).
  const restart = Date.parse(restartedAt(commentsOf(events)));
  const started = Date.parse(start.created_at);
  if (restart > started || (!draft && restart === started)) return null;
  if (isRedFix(issue) && pendulumEvent(start)) return null;
  const ok = yield { trust: start };
  if (ok === true) return null;
  if (ok === "unread") {
    yield { retry: `#${n}'s start permission` };
    return "who started it could not be checked; next tick";
  }
  yield { refuse: { at: start.created_at, id: start.id, actor: start.actor ?? null, draft: start.event === "unlabeled" } };
  return `started by ${start.actor?.login || "someone"}, who cannot push and is no maintainer the workflow names: not run`;
}

/**
 * A restart of Objective `n` GitHub refused (its branch stays), as steps: `{write: "block"}`, the Block that names the
 * fix, then `{write: "unlabel"}`, the restart label off, so the person re-applies it once fixed. The label is what a tick
 * reads the restart from, so it comes off only once the Block is on record. Returns whether both were written; one
 * GitHub failed leaves the label on: the next tick restarts again or, with the Block on record, only takes the label off
 * (refusedRestartBlock).
 */
export function* refusedRestartSteps(n, note = log) {
  try {
    yield { write: "block" };
    yield { write: "unlabel" };
    return true;
  } catch (e) {
    note(`  #${n}: its refused restart could not be written (${String(e?.message || e).slice(0, 120)}); the next tick does it`);
    return false;
  }
}

/**
 * Whether `last`, an Objective's newest exit record, is the Block of the refused restart asked for at `asked` (the restart
 * label's event): an earlier tick wrote it and could not take the label off. The restart is not tried again then: each try
 * writes its record anew, retires it again and Blocks again.
 */
export const refusedRestartBlock = (last, asked) => last?.kind === "blocked" && last.stage === "restart" && Date.parse(last.at) >= Date.parse(asked);

/**
 * One write of a tick on Objective `n`, made under its lease (`take`: reconcile.mjs withLease around the write). What
 * the write returned; or null, with a `retry` named, when it is the next tick's: another pass holds the lease, who holds
 * it could not be read, or GitHub failed the lease or the write (`action`, said with the failure). The one place a tick
 * owes a write to the next, so no write's failure ends the tick for the Objectives after it.
 */
export async function leasedWrite(n, action, take, { retry, note = log }) {
  let got;
  try {
    got = await take();
  } catch (e) {
    note(`  #${n}: ${action} failed (${String(e?.message || e).slice(0, 120)}); the next tick does it`);
    retry(`#${n}'s ${action}`);
    return null;
  }
  if ("result" in got) return got.result;
  note(`  #${n}: ${got.unread ? "who holds it could not be read" : `${got.held.holder} holds it for ${got.held.action}`}; ${action} waits`);
  retry(`#${n}'s lease`);
  return null;
}

/**
 * The stopped pass on an Objective listed under `label` that a person stopped (unlabeled, or made a draft): "tidy"
 * (stop.mjs applyStop) now; for a Running one, whose stage may still be stopping itself, only once STOP_GRACE_MS has
 * passed since the stop (`off`, its time; null when none is on the timeline), "wait" until then, "retry" when that time
 * is unread (undefined).
 */
export function stopDue(label, off, now) {
  if (label !== "pendulum:running") return "tidy";
  if (off === undefined) return "retry";
  return off && now - Date.parse(off) < STOP_GRACE_MS ? "wait" : "tidy";
}

/**
 * Whether the redraw of an Objective to `state`, its state labels now `labels`, is a move between Queued and Waiting
 * (#1356): one the dispatcher holds until after its starts (waitingDraws), since no pass decides on it.
 */
export const waitingDraw = (state, labels) => state === "Waiting" || (state === "Queued" && (labels || []).includes(PROJECTION.Waiting.label));
/**
 * The most Waiting draws one tick makes (#1356). Each is up to two writes (the label, the card), and GitHub's secondary
 * rate limit allows 80 content-creating requests a minute: a repository with dozens of Objectives that turn Waiting at
 * once (one had 57) would spend the minute on them; 30 leaves the tick's own writes room.
 */
export const WAITING_DRAWS = 30;

/**
 * The held Waiting draws in the order one tick makes them (#1356): those whose label is wrong first, then those whose
 * label is right and only the card is not. A card the token cannot move is redrawn every tick, and would otherwise fill
 * the WAITING_DRAWS a tick ahead of Objectives still missing their label.
 */
export const waitingOrder = (draws) => {
  const labelWrong = ({ r, state }) => (state === "Waiting") !== (r.facts.labels || []).includes(PROJECTION.Waiting.label);
  return [...draws.filter(labelWrong), ...draws.filter((d) => !labelWrong(d))];
};

/** Whose comment is Pendulum's to edit, as upsertComment (github.mjs) has it. */
const ownComment = (c) => (selfLogin() ? isSelf(c) : trustedAuthor(c));
/** An after-label delete that failed, retried by this process's next tick (unusedAfterLabels reads them all again). */
let afterDeletePending = false;

/**
 * Write what waitingWrites (waiting-note.mjs) decided for Objective `n`: its after-labels, then its comment, each on
 * its own, so a refused label never keeps the comment from being written. A failed write is logged; the next tick
 * tries again. Returns whether any label was taken off.
 */
async function applyWaitingWrites(repo, n, w, opts) {
  let removed = false;
  try {
    if (w.add.length) await addLabels(repo, n, w.add, opts);
    for (const l of w.remove) {
      await removeLabel(repo, n, l, opts);
      removed = true;
    }
  } catch (e) {
    log(`  #${n}: its after-labels: ${String(e?.message || e).slice(0, 120)}`);
  }
  try {
    if (w.note?.id) await rest(`repos/${repo.full}/issues/comments/${w.note.id}`, { ...opts, method: "PATCH", body: { body: w.note.body } });
    else if (w.note) await rest(`repos/${repo.full}/issues/${n}/comments`, { ...opts, method: "POST", body: { body: w.note.body } });
  } catch (e) {
    log(`  #${n}: what it waits on: ${String(e?.message || e).slice(0, 120)}`);
  }
  return removed;
}

/**
 * The Objectives a project holds this tick, `{number: reason}`: the sub-issues its compare holds (project.mjs
 * projectHolds), with each parent that compares first marked `compares`, which its start reads (logic.mjs
 * openBlockersOf), and each held sub-issue marked `comparing` with that parent, which its waiting note shows
 * (tendWaitingNotes). A parent is one of `wanted` with an open sub-issue; one whose comments or sub-issues this tick did
 * not read is left as it is: unknown, never "not compared". Its sub-issues are one read a tick, for a parent that
 * waits; those of another repository are left out (their numbers mean nothing here), and count as open while they are.
 * A parent holds its sub-issues only while its compare can start now or runs (`refused(issue)`: a hold of this tick's
 * own on its start), and not while its stage is paused (project.mjs stagePaused: a usage limit's wait). A Blocked-by relation between a parent and its own sub-issue could never clear: it is removed on
 * GitHub, once, with a comment on the issue; where that fails, the issue is held with that reason, said the same way.
 */
async function projectWaits(repo, wanted, recon, statuses, { refused, dryRun, ...opts }) {
  const by = new Map(wanted.map((i) => [i.number, i]));
  const parents = [];
  const held = {};
  const comparing = wanted.filter((i) => openChildrenOf(i).open && Array.isArray(recon[i.number]?.facts.read?.comments));
  const lists = new Map();
  await pooled(comparing, RELATION_READS, async (i) => lists.set(i.number, await rest(`repos/${repo.full}/issues/${i.number}/sub_issues?per_page=100`, { ...opts, paginate: true }).then((r) => r || [], () => null)));
  for (const issue of comparing) {
    const kids = openChildrenOf(issue);
    const comments = recon[issue.number].facts.read.comments;
    const listed = lists.get(issue.number);
    // Its sub-issues unread: nothing is known of its compare, and nothing is held on that.
    if (!listed) continue;
    const children = listed.filter((i) => String(issueRepo(i)).toLowerCase() === repo.full.toLowerCase()).map((i) => i.number);
    for (const d of dryRun ? [] : ownBlockers({ number: issue.number, children }, by, repo.full)) {
      const said = (failed) => {
        const body = `${ownBlockerMark(d.issue)}\n${ownBlockerNote({ blocker: d.blocker, parent: issue.number, failed })}`;
        const have = recon[d.issue]?.facts.read?.comments;
        return Array.isArray(have) && have.some((c) => ownComment(c) && c.body === body) ? null : upsertComment(repo, d.issue, ownBlockerMark(d.issue), ownBlockerNote({ blocker: d.blocker, parent: issue.number, failed }), opts).catch(() => null);
      };
      try {
        // A 404: it is gone already (removed by hand, or by a tick whose answer was lost).
        await rest(`repos/${repo.full}/issues/${d.issue}/dependencies/blocked_by/${by.get(d.blocker)?.id ?? (await rest(`repos/${repo.full}/issues/${d.blocker}`, opts)).id}`, { ...opts, method: "DELETE" }).catch((e) => (e?.status === 404 ? null : Promise.reject(e)));
        dropBlocker(by.get(d.issue), d.blocker);
        await said("");
        log(`  #${d.issue}: its Blocked-by #${d.blocker} was removed: a project's parent and its own sub-issue wait on each other as it is`);
      } catch (e) {
        // Still on GitHub: every stage would stop on it, so none starts, and the issue says why.
        const failed = String(e?.message || e).slice(0, 120);
        held[d.issue] = `blocked by #${d.blocker}, its own ${d.blocker === issue.number ? "parent" : "sub-issue"}, a relation Pendulum could not remove (${failed})`;
        await said(failed);
      }
    }
    const record = compareIn(comments, issue.number, ownComment);
    const entries = acceptanceEntries(issue.body);
    const compared = !compareDue(record, { entries, children, saidAt: saidAtOf(comments, personAnswer) });
    parents.push({ number: issue.number, open: kids.open, compared, homes: homesStand(record, entries), children, state: statuses[issue.number], paused: stagePaused(recon[issue.number]?.decision), blocked: openBlockersOf({ ...issue, compares: true }, repo.full).count, refused: refused(issue) });
  }
  const holds = projectHolds({ parents, fresh: (n) => !(recon[n]?.facts.exits?.length > 0) });
  for (const issue of wanted) if (holds.compares.includes(issue.number)) issue.compares = true;
  for (const p of parents) for (const n of p.children) if (!p.homes && holds.held[n] && holds.compares.includes(p.number) && by.has(n)) by.get(n).comparing = by.get(p.number);
  return { ...holds.held, ...held };
}

/**
 * The linked Objectives with no parent (lib/project-group.mjs, #1738): each set Blocked-by dependencies join is judged
 * once, by its first member that can start, and nobody waits for that. The Objective named to judge gets its record
 * here, which its stage reads; one that has a parent already is recorded so and judges nothing. Only an Objective whose
 * relations and comments this tick read is counted: unknown joins no set. (The judge's stage leaves out a member
 * whose author Pendulum does not trust.)
 */
async function groupJudging(repo, wanted, recon, statuses, { dryRun, ...opts }) {
  if (dryRun) return;
  const here = new Set(wanted.filter((i) => Array.isArray(i.blockedBy) && Array.isArray(recon[i.number]?.facts.read?.comments)).map((i) => i.number));
  const by = new Map(wanted.map((i) => [i.number, i]));
  const sets = linkedSets([...here].map((n) => ({ number: n, blockedBy: by.get(n).blockedBy.filter((b) => b.state === "open" && (!b.repo || b.repo === repo.full)).map((b) => b.number) })));
  const of = (n) => {
    const f = recon[n].facts;
    return { fresh: !(f.exits?.length > 0) && !f.pr, ready: statuses[n] === "Queued" && !openBlockersOf(by.get(n), repo.full).count, project: openChildrenOf(by.get(n)).total > 0, record: groupIn(f.read.comments, n, ownComment) };
  };
  for (const j of groupJudges({ sets, of })) {
    try {
      const parent = await rest(`repos/${repo.full}/issues/${j.number}/parent`, opts).then((p) => p?.number ?? null, (e) => (e?.status === 404 ? null : Promise.reject(e)));
      // Named on the judge alone; part of a project already, on every member, so the set is read no more.
      for (const n of parent ? j.members : [j.number]) await upsertComment(repo, n, groupMark(n), groupNote({ members: j.members, verdict: parent ? "parent" : null }), opts);
    } catch (e) {
      // Not named: the next tick names it again.
      log(`  #${j.number}: linked set: ${String(e?.message || e).slice(0, 120)}`);
    }
  }
}

/**
 * What each Objective of this tick waits on, where a phone shows it (#1550, waiting-note.mjs): its after-labels and its
 * comment, from the relations already read for the starts, written only where they differ. `statuses`: each one's
 * state this tick; `started`: the ones this tick picked, Running from now; `kept`: the kept reads (keptOf), which lose
 * one whose comment this edits, so the next tick sees the edit and does not write it again. Returns whether any label was taken off.
 */
async function tendWaitingNotes(repo, { wanted, recon, statuses, started, objectiveLabel, tends, kept }, opts) {
  const zone = repositoryZone();
  let removed = false;
  for (const issue of wanted) {
    const r = recon[issue.number];
    if (!r || r.decision.stops || !tends(issue)) continue;
    // Built ahead, its draft PR waiting for its blocker (#1729): its after-labels say which, as a Waiting one's do.
    const builtAhead = r.decision.action === "wait" && r.decision.event === BLOCKER_EVENT;
    const state = started.includes(issue.number) ? "Running" : builtAhead ? "Waiting" : statuses[issue.number] === "Queued" ? shownState(r.decision, issue, r.facts.labels) : statuses[issue.number];
    const read = Array.isArray(issue.blockedBy) ? issue.blockedBy : noBlockersCounted(issue) ? [] : undefined;
    // A sub-issue its project's compare holds (projectWaits) shows that parent as what it waits on, label and comment.
    const p = issue.comparing;
    const blockedBy = p && read ? [...read, { number: p.number, repo: repo.full, state: "open", title: p.title ?? "", labels: p.labels, compares: true }] : read;
    const w = waitingWrites({ number: issue.number, here: repo.full, state: p && read && state === "Queued" ? "Waiting" : state, labels: labelNames(issue), blockedBy, total: issue.issue_dependencies_summary?.total_blocked_by ?? null, children: openChildrenOf(issue), comments: r.facts.read?.comments ?? [], own: ownComment, objectiveLabel, zone });
    if (!w.add.length && !w.remove.length && !w.note) continue;
    removed = (await applyWaitingWrites(repo, issue.number, w, opts)) || removed;
    if (w.note) kept.delete(issue.number);
    issue.labels = labelNames(issue).filter((l) => !w.remove.includes(l)).concat(w.add).map((name) => ({ name }));
  }
  return removed;
}

/**
 * A stopped, drafted, unlabelled or closed Objective's after-labels taken off and its comment ended (waitingWrites'
 * `stopped`). `comments`: its comments as read, else read here, and only for one still carrying an after-label.
 * Returns whether any label was taken off.
 */
async function endWaitingNote(repo, issue, comments, opts) {
  if (!comments && !afterLabelsOf(issue.labels).length) return false;
  comments ??= await listComments(repo, issue.number, opts).catch(() => null);
  if (!comments) return false;
  const w = waitingWrites({ number: issue.number, here: repo.full, state: "stopped", labels: labelNames(issue), comments, own: ownComment });
  if (!w.remove.length && !w.note) return false;
  const removed = await applyWaitingWrites(repo, issue.number, w, opts);
  issue.labels = labelNames(issue).filter((l) => !w.remove.includes(l)).map((name) => ({ name }));
  return removed;
}

/**
 * Delete the repository's after-labels no open Objective (`listed`) carries (unusedAfterLabels): one read of its
 * labels, made only when this tick took one off or an earlier delete failed.
 */
async function deleteUnusedAfter(repo, listed, opts) {
  const labels = await rest(`repos/${repo.full}/labels?per_page=100`, { ...opts, paginate: true }).catch((e) => (log(`after-labels not listed (${String(e?.message || e).slice(0, 120)})`), null));
  if (!Array.isArray(labels)) return void (afterDeletePending = true);
  afterDeletePending = false;
  for (const l of unusedAfterLabels(labels, listed)) {
    await rest(`repos/${repo.full}/labels/${encodeURIComponent(l)}`, { ...opts, method: "DELETE" }).catch((e) => {
      if (e.status === 404) return;
      afterDeletePending = true;
      log(`  label ${l}: not deleted (${String(e?.message || e).slice(0, 120)})`);
    });
  }
}

/**
 * The issues among `list` (each carrying pendulum:waiting) a person stopped, by Draft or by taking `label` off (stop.mjs
 * stopCause), that this process tends: the stopped pass takes their Waiting label off (#1356).
 */
export const waitingStops = (list, label, tends = () => true) => list.filter((i) => ["draft", "unlabeled"].includes(stopCause(i, label)) && tends(i));

/**
 * Whether a closed Objective's PR still open (`pr`, its open PR on pendulum/<n>, null for none or a failed read) is to
 * be stopped while its state label waits for its finish card (#589): only when there is something to stop (the PR out
 * of draft, or still carrying the review label), so a tick that finds it stopped writes nothing.
 */
export const closedPrNeedsStop = (pr) => !!pr && !(pr.draft === true && !(pr.labels || []).some((l) => l.name === REVIEW_LABEL));

/**
 * A closed Objective's PR still open, stopped while its state label waits for its finish card (#589): out of the merge
 * queue, back to a draft, its review label off (stop.mjs applyStop, the label left), when closedPrNeedsStop says so. A
 * failed read stops nothing this tick; the next one tries again. Steps of doneSteps.
 */
function* stopClosedPrSteps() {
  let pr = null;
  try {
    pr = yield { read: "open-pr" };
  } catch {
    pr = null;
  }
  if (closedPrNeedsStop(pr)) yield { write: "stop-pr", pr };
}

/**
 * The Done pass's tidy of one closed Objective (`number`, its state `labels`, its issue `closed` as listed, null when not
 * listed) as steps (steps.mjs), in the order they are made: `{read: "open-pr"}`, `{write}` stop-pr ({pr}), book (the
 * closing merge's claim on the plan ledger, act.mjs bookClosingMerge, whenever its finish is due), card (its
 * finish card: postFinishCard's answer, or its failure thrown in), done-record (the Done record under a person's login),
 * open-lines (a project's parent, one with sub-issues as its issue is listed, closed with lines of its list not
 * proved: one comment that names them, project-review.mjs closedParentLines; no other closed Objective is read for it),
 * label (its state label off), card-move (its card to Done) and stop (stop.mjs applyStop). `local`: this dispatcher is a
 * local loop's; `asPerson`: it acts under a person's login; `now`: the tick's clock; `note`: where its lines go (the log).
 * Returns {done, finished, owed}: whether it was tidied, whether its finish card was posted or updated, and `owed`, true
 * when GitHub failed the label for now: nothing records its finish, so the next tick tidies it again.
 *
 * The finish card (finish-card.mjs) is written at its first tidy for every Objective Pendulum ran whose finish is
 * not on record yet (`due`: it has exit records and the newest is not `finished`, read from its records, never from a
 * state label: a review stage's own merge clears the label and still gets its card), merged or closed without merging
 * (#589), by one route only:
 * a local loop for a `pendulum:local` Objective, the Action for any other, so a loop with --all beside a running Action
 * never posts a second card (it tidies the Action's Objectives but posts for none). One that met a passing failure
 * (GitHub's 5xx, its rate limit, the network) leaves the label for a later tick (the cron's or the loop's; no wake of its
 * own), up to FINISH_RETRY_MS after the close; after that, or on any other failure, the tidy goes on without it. Another
 * route's Objective whose card is due (closed within FINISH_RETRY_MS) is left for that route's Done pass until then
 * (#565): the `finished` record a tidy here writes would leave it none. Its PR is stopped here at once all the same (out of the merge queue, back to a draft; the label stays), so a
 * hand-close with its PR still open never leaves it queued for a day. One past that window (its route not running) is
 * tidied here as before.
 */
export function* doneSteps({ number, labels, due = false, closed, local, asPerson, now = new Date(), note = log }) {
  const ours = !!closed && hasLocalLabel(closed) === local;
  if (due && closed && !ours && +now - Date.parse(closed.closed_at) < FINISH_RETRY_MS) {
    yield* stopClosedPrSteps();
    return { done: false, finished: false };
  }
  let finished = false;
  // The merge that closed the issue books its claim on the plan ledger first (act.mjs bookClosingMerge): no reconcile
  // pass follows it, so nothing else would. A passing failure, or records it could not read this tick (`retry`), waits
  // for a later tick, as the card's does.
  if (due && closed) {
    try {
      yield { write: "book" };
    } catch (e) {
      const again = (transientError(e) || e?.retry === true) && +now - Date.parse(closed.closed_at) < FINISH_RETRY_MS;
      note(`  #${number}: plan ledger: ${String(e?.message || e).slice(0, 120)}; ${again ? "it is booked at a later tick" : "the tidy goes on without it"}`);
      if (again) {
        yield* stopClosedPrSteps();
        return { done: false, finished };
      }
    }
  }
  if (due && closed && ours) {
    let card;
    try {
      card = yield { write: "card" };
    } catch (e) {
      card = e;
    }
    if (card === "posted" || card === "updated") {
      finished = true;
      note(`  #${number}: closed; its finish card is ${card}`);
    } else if (card === "no self") note(`  #${number}: Pendulum's own login is unknown, so its records cannot be trusted; no finish card`);
    else if (card instanceof Error) {
      const again = transientError(card) && +now - Date.parse(closed.closed_at) < FINISH_RETRY_MS;
      note(`  #${number}: finish card: ${String(card.message).slice(0, 120)}; ${again ? "it is tried again at a later tick" : "the tidy goes on without it"}`);
      // Waiting for its card, a PR it left open is stopped now all the same, never left queued for a later tick.
      if (again) {
        yield* stopClosedPrSteps();
        return { done: false, finished };
      }
    }
  }
  // Under a person's login, the removal is recorded as Pendulum's before it is made, or waits for the next tick.
  if (labels.length && asPerson) {
    try {
      yield { write: "done-record" };
    } catch (e) {
      note(`  #${number}: Done record: ${String(e.message).slice(0, 120)}; its labels wait for the next tick`);
      return { done: false, finished };
    }
  }
  // A project's parent closed with open lines is told so, once a close (#1750), at the tidy its finish or its labels
  // bring: a card that only never reaches Done repeats nothing. It holds nothing; a passing failure waits for the
  // next tick as the label's does (`owed`), up to FINISH_RETRY_MS after the close, and any other is said.
  if (closed?.sub_issues_summary?.total > 0 && (due || labels.length)) {
    try {
      yield { write: "open-lines" };
    } catch (e) {
      const again = transientError(e) && +now - Date.parse(closed.closed_at) < FINISH_RETRY_MS;
      note(`  #${number}: its open lines: ${String(e?.message || e).slice(0, 120)}; ${again ? "they are read again at the next tick" : "the tidy goes on without them"}`);
      if (again) return { done: false, finished, owed: true };
    }
  }
  // A label GitHub fails for now waits for the next tick, as the card does, with no finish recorded (`owed`). One it
  // refuses is said, and the tidy goes on: thrown, it would end the tidy of every closed Objective after this one.
  try {
    yield { write: "label" };
  } catch (e) {
    note(`  #${number}: its state label: ${String(e?.message || e).slice(0, 120)}; ${transientError(e) ? "the next tick takes it off" : "the tidy goes on with it"}`);
    if (transientError(e)) return { done: false, finished, owed: true };
  }
  try {
    yield { write: "card-move" };
  } catch {
    // The board is a view: a failed move leaves it for the next tick's.
  }
  // Closing the issue stops its Objective: a PR it left open goes back to a draft without the review label, so the merge
  // queue never merges it (a merged PR is no longer open; a split part's leaves the issue open).
  yield { write: "stop" };
  return { done: true, finished };
}

/**
 * The record with each starting marker since `since` settled by its launch job as GitHub lists it, as steps: `read`
 * jobs or run (`run`, `what` the read's name; answered `{value}` or `{error}`, never thrown), `retry` (`what`: read
 * again soon), `lock: "base"` (the record lock's base, null when unread) and `record` (writeSandboxRecord on Objective
 * `record` with `next` and `base`). A job that ended with the marker still there is stored as a `lost` start (under the
 * record lock, with the marker read again there: a launcher's outcome written meanwhile settles it instead (refused),
 * and this tick goes on from the record read there; a dry run only reads), one queued or running is in flight. A marker
 * that names no run names no launch job: none is in flight. A run GitHub no longer holds (a 404 or 410: deleted,
 * expired) runs no launch job either: lost at the marker's time. `ownRun`'s marker (this run's own) is in flight.
 * Returns `{record, flight, unread}`: `flight` null when none is in flight, else when to look again: the started job's
 * own limit, or Infinity while it waits for a runner or its group (its end ticks the dispatcher; the cron is the
 * backstop). Any other read that fails says nothing of the launch: in flight, read again on a retry, up to the
 * unread-claim bound (`claimPause` from the marker, at `now`). Past it, a read that still fails (not rate limited)
 * returns `unread` too, `{run, read, code}`, the read named: the caller Blocks the Objective with cause `pendulum`, its
 * notice naming that read.
 */
export function* markerSteps(n, record, since, { claimPause, dryRun = false, ownRun = process.env.GITHUB_RUN_ID, now = Date.now }) {
  let rec = record;
  let flight = null;
  let unread = null;
  const look = (t) => (flight = flight === null ? t : Math.min(flight, t));
  for (const m of pendingMarkers(record, since)) {
    if (m.run && m.run === ownRun) {
      look(Infinity);
      continue;
    }
    let state = { ended: m.at };
    if (m.run) {
      let failed = `run ${m.run}'s jobs`;
      const jobs = yield { read: "jobs", run: m.run, what: failed };
      state = jobs.error ? null : launchJobState(jobs.value, n);
      let error = jobs.error;
      if (state?.unlisted) {
        failed = `run ${m.run}`;
        const run = yield { read: "run", run: m.run, what: failed };
        if (run.error) error = run.error;
        else state = launchJobState(jobs.value, n, run.value);
      }
      if (error && runGone(error)) state = { ended: m.at };
      else if (error && !error.rateLimited && now() - Date.parse(m.at) > claimPause) {
        unread ??= { run: m.run, read: failed, code: Number.isInteger(error.status) && error.status > 0 ? `HTTP ${error.status}` : error.transport ? "network" : "error" };
        continue;
      } else if (error) {
        yield { retry: `#${n}'s launch job` };
        look(Infinity);
        continue;
      }
    }
    if (state.running) {
      look(state.until === null ? Infinity : state.until + 1000);
      continue;
    }
    const lost = { run: m.run, stage: m.stage, at: state.ended ?? new Date(now()).toISOString() };
    if (!dryRun) {
      const base = yield { lock: "base" };
      let w = null;
      if (base) {
        try {
          w = yield { record: n, next: (cur) => lostLaunch(cur, lost), base };
        } catch {
          w = null;
        }
      }
      if (!w?.ok && !w?.refused) {
        log(`  #${n}: its lost launch (run ${m.run || "none"}) was not stored; next tick`);
        yield { retry: `#${n}'s lost launch` };
        look(Infinity);
        continue;
      }
      // Refused: the marker was gone under the lock (its launcher's outcome landed after this tick's read): the record
      // read there is GitHub's, not this tick's copy with a lost start the record does not hold.
      if (w.refused) {
        rec = w.record ? { ...rec, ...w.record } : rec;
        continue;
      }
    }
    rec = lostLaunch(rec, lost) ?? rec;
  }
  return { record: rec, flight, unread };
}

/**
 * What a tick does with a stage start not seen since `since` once its markers are settled (markerSteps' `{record,
 * flight}`), at `now` (ms): `{relaunch: true}` (name it again now), or `{due: kind, at}` (a wake of that kind at `at`).
 * A launch in flight is not named again before its marker turns into an outcome (a start-retry at its flight, Infinity
 * arming none); a failed start is tried again after its pause (logic.mjs startRetryAt); one that never ran gets
 * RELAUNCH_GRACE_MS for its own launch first, a wake of kind `grace`, or a start-retry when its launch job just failed
 * (`failed`: the tick names it), since that launch will not come.
 */
export function relaunchAfter({ record, flight }, since, now, { grace, failed = false }) {
  if (flight !== null) return { due: "start-retry", at: flight };
  const again = startRetryAt(record, since, now);
  if (again !== null) return now >= again ? { relaunch: true } : { due: "start-retry", at: again };
  return now - Date.parse(since) > RELAUNCH_GRACE_MS ? { relaunch: true } : { due: failed ? "start-retry" : grace, at: Date.parse(since) + RELAUNCH_GRACE_MS + 1000 };
}

export async function dispatch(inputs, { token, known = null, decisionRole = "dispatcher", notice = null, now = new Date(), dryRun = false, localTake = null, localHeld = {}, localHold = null, localStopped = {}, localLive = null, localStopping = null, localMarked = null, localSince = null, adopt = false, failedLaunch = null, thirdPartyReads = null, readCache = null, kept = null, event = null, jobToken = null, commands = null }) {
  const repo = repoOf(inputs.repo);
  // Whether this dispatcher is the sandbox route's: a cloud sandbox set (PENDULUM_SANDBOX) and a backend whose Objectives
  // run in it. A local loop's (serve) never is: its Objectives run on its box, so it writes no sandbox record, launch
  // entry or lock, and a lost launch never counts against one of them (#235). It reads a record only to see a live lease
  // (stageHolds), so it neither restarts nor Blocks a stage the sandbox still runs. The repository's spend is read as
  // the sandbox setting says either way (todaysSpend), since that is where the Action's stages record it.
  const sandbox = !!inputs.sandbox && backend().trigger.sandboxRoute === true;
  // How long a local loop's Objective may stay paused while the loop is away before it Blocks (claim_pause_hours).
  const claimPause = inputs.claimPauseMs ?? LEASE_PAUSE_MS;
  const pauseText = claimPause === 24 * 3600_000 ? "a day" : `${Number((claimPause / 3600_000).toFixed(2))} h`;
  // notice: local mode's App for Blocked notices (session.mjs applyExit); null on Actions, where the App posts everything.
  // Conditional reads (rest's `cache`, #715): every read of this tick goes with its page's last ETag, and a local loop
  // keeps the Map across its ticks (serve's merge pass read ~17 unchanged pages a tick for each PR it waited on), so an
  // unchanged page answers 304, which GitHub's rate limit does not count. Writes ignore it.
  const opts = { token, notice, cache: readCache ?? new Map() };
  const cached = opts;
  // An Actions tick (#1023) reads the Objectives' listing and their issues' comments and timelines with the job's
  // GITHUB_TOKEN (`jobToken`: issues and Actions read, its own 1,000 calls an hour apart from the App's), their authors'
  // access still read with the App's (github.mjs listComments `authors`). Writes, pull requests, checks, Projects and
  // permission reads stay the App's.
  const reads = jobToken ? { token: jobToken, cache: opts.cache, authors: opts } : opts;
  // Actions reads (live jobs, usage artifacts) use the job token (actions: read), which the App has not.
  const readToken0 = { token: inputs.githubToken || token, cache: opts.cache };
  const watch = stopwatch();
  // This tick's mark among the process's rate-limit meetings: what refuses it from here on (tickLimit, tickHoldUntil).
  const spentFrom = spentMeetings();
  // Every moment at which only time changes what this dispatcher does (logic.mjs WAKE_KINDS): the wake job sleeps to
  // the earliest of its kinds; the rest are listed so the log shows each wait and whose it is.
  const deadlines = [];
  const due = (issue, kind, ms) => {
    if (Number.isFinite(ms)) deadlines.push({ issue, kind, at: new Date(ms).toISOString() });
  };
  // A read this run could not make: read again soon, once (nextWake arms no retry from a retry's own run). One that met
  // GitHub's rate limit spent waits for its reset instead, however often (rateLimitDeadlines, at the end of the tick),
  // whichever read it was and whatever its catch kept of the error: the client records each meeting (tickLimit).
  // The stage each relaunch names, for its starting marker; the Objectives whose last start the vendor refused
  // (`{n, at, flight}`, at its streak's first refusal, `flight` its own retry still in flight), which hold this route's new picks unless another Objective's record
  // shows the vendor serving it since (logic.mjs vendorEvidence); every sandbox record read this tick, by Objective.
  const relaunchStage = {};
  const vendorHeld = [];
  const boxRecords = new Map();
  // The dispatcher runs' jobs, and the runs themselves where needed, read once a run this tick: where each starting
  // marker's launch job stands (launchJobState). Each read settles to `{value}` or `{error}`.
  const markerReads = new Map();
  const readOnce = (key, read) => {
    if (!markerReads.has(key)) markerReads.set(key, read().then((value) => ({ value }), (error) => (log(`  ${key} could not be read (${error?.status || String(error?.message || error).slice(0, 120)})`), { error })));
    return markerReads.get(key);
  };
  let markerBase;
  // markerSteps made on GitHub: each run's reads once a tick (readOnce), the record lock's base once.
  const settleMarkers = (n, record, since) =>
    drive(markerSteps(n, record, since, { claimPause, dryRun }), async (step) => {
      if (step.read === "jobs") return readOnce(step.what, () => runJobs(repo, step.run, readToken));
      if (step.read === "run") return readOnce(step.what, () => actionsRun(repo, step.run, readToken));
      if ("retry" in step) return retry(step.retry);
      if (step.lock === "base") return (markerBase ??= await lockBase(repo, opts).catch(() => null));
      return writeSandboxRecord(repo, step.record, opts, step.next, { base: step.base });
    });
  // The Block for a launch whose dispatcher run stayed unreadable past the bound (settleMarkers `unread`): Pendulum
  // cannot tell whether it started, so the Objective stops with one notice naming the read, never a silent wait.
  const blockUnreadLaunch = async (issue, { run, read, code }, stage) => {
    const n = issue.number;
    vanished.push(n);
    statuses[n] = "Blocked";
    log(`  #${n}: its ${stage} launch (dispatcher run ${run}) unread for over a day (${read}: ${code}); Blocked`);
    if (!dryRun) await blockWait(n, { reason: `its ${stage} launch, named by dispatcher run ${run}, has been unknown for over a day: ${read} could not be read (${code}), so Pendulum cannot tell whether it started; resume once GitHub answers that read`, cause: "pendulum" });
  };
  const retry = (what) => {
    if (!deadlines.some((d) => d.kind === "retry")) due(null, "retry", now.getTime() + RETRY_WAKE_MS);
    log(`${what} unread this tick; a retry is due`);
  };
  // The sandbox record of Objective n, as `{ record }` (null: none written), or null when its comments could not be
  // read: a failed read is no absent record, so the caller decides nothing on that Objective this tick (#430).
  const recordRead = async (n) => {
    const comments = await listComments(repo, n, opts).catch(() => null);
    if (comments) return { record: sandboxRecord(comments, n) };
    retry(`#${n}'s sandbox record`);
    return null;
  };
  // Markers and claims written by people are trusted by write access, which their association may not show this token.
  await primeWriters(repo, opts, { maintainers: inputs.maintainers });
  // Whose label counts as a person's go (stop.mjs labelTrust): a restart's, and the Objective label re-applied. One check
  // per tick, so each login's permission is read at most once.
  const mayGo = labelTrust(repo, opts);
  // Pendulum's note that a go was not taken (stop.mjs refusedMarker), once per go: one already on the timeline read here
  // costs no call. `stays`: the state the Objective keeps.
  const refuseGo = async (n, events, r, stays) => {
    if (dryRun || goNoted(events, n, r)) return;
    const note = refusalNote(r, { label: inputs.objectiveLabel, stays, issue: n, repo: repo.full });
    log(`  #${n}: ${note.line}`);
    await upsertComment(repo, n, refusedMarker(n, r), note.body, opts).catch((e) => log(`  #${n}: refusal note: ${String(e?.message || e).slice(0, 120)}`));
  };
  // The Action's live jobs (work and review, by Objective), read at most once a tick for the restart and recovery passes;
  // a read that fails is `{failed}`.
  let liveJobsRead = null;
  const liveJobs = () => (liveJobsRead ??= activePendulumJobs(repo, readToken0, { strict: true }).catch(() => ({ failed: true })));
  // Each Objective's comments and timeline as last read (reconcile.mjs keptOf), by number: a local loop keeps the Map
  // across its ticks (#996), so one its listing shows unchanged is not read again. `checked`: when the listing that
  // last found it current was asked for.
  const keptReadsOf = kept ?? new Map();
  const listedAt = Date.now();
  // The job token's own limit spent or refused: the App's token lists them.
  const listed = await listIssuesByLabel(repo, inputs.objectiveLabel, reads).catch((e) => (reads === opts ? Promise.reject(e) : listIssuesByLabel(repo, inputs.objectiveLabel, opts)));
  const routes = (i) => backend().trigger.routes(i);
  // A draft (pendulum:draft, lib/stop.mjs) is never run, its Objective label on or not: no pass below sees it. A Running
  // or In-review one (a person made a running Objective a draft) is stopped: the stopped pass tidies it.
  const { drafts, issues: open, draftSkips } = draftSplit(listed, inputs.objectiveLabel, { named: inputs.issue, routes });
  if (drafts.length) log(`drafts (${DRAFT_LABEL}), never run though labelled ${inputs.objectiveLabel}: ${drafts.map((n) => `#${n}`).join(", ")}`);
  // An Actions tick (`event`, #1023) reads nothing of a local loop's Objectives, and only the Objectives its event names
  // (tickScope); a local loop's own tick reads every one. `readable`: the ones this tick may read on a later need (the
  // Running count for a start, widen below).
  // The sandbox route's vendor-outage hold reads every Running Objective's record before a start: full there (#1023).
  const scope = event && !inputs.sandbox ? tickScope(event.name, event.payload, { listed: open, routes, maxConcurrent: inputs.maxConcurrent, objectiveLabel: inputs.objectiveLabel }) : { full: true };
  // A local loop's Objectives an Actions tick still reads, from the listing alone: on a full tick, one In review (a
  // sibling a start's overlap note names, overlap.mjs); on a scheduled one, one Running or In review that has
  // not changed for the claim pause (its loop may never come back: the Action Blocks it).
  const quiet = (i) => event?.name === "schedule" && Date.parse(i.updated_at) < new Date(now).getTime() - claimPause && labelNames(i).some((l) => l === PROJECTION.Running.label || l === PROJECTION["In review"].label);
  const readsHere = (i) => routes(i) || (scope.full && labelNames(i).includes(PROJECTION["In review"].label)) || quiet(i);
  const issues = event ? tickReads(open, scope, readsHere) : open;
  const readable = event ? tickReads(open, { full: true }, readsHere) : open;
  const narrowed = !scope.full;
  if (narrowed) log(`${event.name} names ${scope.issues.map((n) => `#${n}`).join(", ")}: only ${issues.length ? issues.map((i) => `#${i.number}`).join(", ") : "the listing"} read this tick`);
  // This route's Objectives a tick tends: an Actions tick none of a local loop's (#1023).
  const tends = (i) => backend().trigger.tends(i) && (!event || readsHere(i));
  watch.mark("issues");

  // One explicit issue (workflow_dispatch) still obeys the state and blocking rules, not the caps.
  // Routing first: pendulum:local Objectives are a local loop's, the rest the Action's (lib/local.mjs). `adopt`: a local
  // loop where no Action runs (local.mjs actionState) also takes the Queued ones without pendulum:local, each labelled
  // pendulum:local just before it is marked Running, so every later pass routes it by its label (#455).
  // Before the facts are read every candidate counts; once they are, only a Queued one is adoptable.
  // Each candidate's state, filled once the facts are read (empty until then: every candidate counts as Queued).
  const statuses = {};
  const adoptable = (i) => adoptableBy(i, { adopt, named: inputs.issue, state: statuses[i.number] ?? "Queued" });
  let wanted = (inputs.issue ? issues.filter((i) => i.number === inputs.issue) : issues).filter((i) => backend().trigger.routes(i) || adoptable(i));
  if (inputs.issue && drafts.includes(inputs.issue)) {
    log(`issue #${inputs.issue} is a draft (${DRAFT_LABEL}); nothing to dispatch`);
    return { ...nothingDispatched(), skipped: draftSkips, reason: "a draft" };
  }
  if (inputs.issue && !wanted.length) {
    log(`issue #${inputs.issue} is not an open ${inputs.objectiveLabel} issue; nothing to dispatch`);
    return { ...nothingDispatched(), skipped: [{ number: inputs.issue, reason: `not open with ${inputs.objectiveLabel}` }], reason: "not an objective" };
  }
  if (inputs.issue && stopCause(wanted[0], inputs.objectiveLabel) !== "restart") {
    const events = await timelineOf(repo, inputs.issue, reads).catch(() => null);
    const hold = await draftActivationHold(events, inputs.issue, inputs.objectiveLabel, mayGo);
    if (hold) {
      log(`  #${inputs.issue}: ${hold}`);
      return { ...nothingDispatched(), skipped: [{ number: inputs.issue, reason: hold }], reason: hold };
    }
  }

  // Today's spend is read beside everything below: it decides only the picks at the end. It never rejects.
  // Read with the job token where there is one (#1023), authors checked with the App's.
  const spend = todaysSpend(repo, inputs, { token: reads.token, authors: opts, fallback: reads === opts ? null : opts, now, cache: opts.cache });

  // Blocking: an issue the listing's dependency summary counts no blocker on needs no read (#895); any other's
  // relations decide, since the summary's open count lags a just-added dependency (#1157, logic.mjs noBlockersCounted,
  // openBlockersOf). They are read in one query for all of them (#1681), and from REST for each issue that query did not
  // answer whole, a few at a time, so the reads beside them stay clear of GitHub's secondary rate limit. Only GitHub's
  // dependency data blocks, never the issue's text. Recorded per issue. Relations not read are
  // unknown, never none (logic.mjs relationFacts): rate limited, the issue waits for the next tick; refused (no issue
  // dependencies on this host, or a token that may not read them), it waits with the cause and the fix named, and
  // doctor's `issue dependencies` row FAILs with the same.
  let relationSource = "none";
  if (wanted.some(noBlockersCounted)) relationSource = "issue dependency counts";
  const counted = wanted.filter((i) => !noBlockersCounted(i));
  // A rate limit is this tick's to skip (a retry wake follows), not the client's to wait out.
  const together = await blockedByRelationsAll(counted, { ...opts, noRateWait: true });
  if (together.size) relationSource = "GraphQL blockedBy";
  for (const issue of counted) if (together.has(issue.number)) issue.blockedBy = together.get(issue.number);
  await pooled(counted.filter((i) => !together.has(i.number)), RELATION_READS, async (issue) => {
    const read = await blockedByRelations(repo, issue.number, { ...opts, noRateWait: true }).then(
      (relations) => ({ relations }),
      (error) => ({ error }),
    );
    const facts = relationFacts(read);
    if (!facts) throw read.error;
    Object.assign(issue, facts);
    if (facts.blockedBy) relationSource = "REST dependencies/blocked_by";
    else if (facts.relationsUnread.next) {
      log(`#${issue.number}: blocked-by relations rate limited (HTTP ${read.error.status}); not picked this tick`);
      retry(`#${issue.number}'s blocked-by relations`);
    } else log(`#${issue.number}: not picked: ${facts.relationsUnread.why}`);
  });
  watch.mark("relations");

  // The board, for the cards the states are drawn on (statuses, declared above with the candidates).
  const project = await findProject(repo, opts).catch((e) => {
    log(`project lookup failed (${e.message.slice(0, 120)}); using labels`);
    return null;
  });
  // A sweep (a local loop's tick, the Action's scheduled one) also lists, in the same query, the board's cards of closed
  // issues not in Done: the closed-card pass below moves them.
  const sweep = !event || event.name === "schedule";
  const board = project ? await boardRead(project, repo, issues.map((i) => i.number), opts, { closed: sweep }) : { cards: {}, closed: null };
  const cards = board.cards;
  watch.mark("board");

  // Every Objective's facts, read once this tick and reconciled (lib/reconcile.mjs): its state for every pass below is
  // that decision's, never a label or a card. One whose facts cannot be read is left alone this tick. A pass that
  // changes an Objective's facts (a restart, an answer taken, a merge followed) reads them again (`reread`).
  // Its open blockers are the ones among the relations read above for the starts (#1467): no read of its own, and
  // none for an Objective this route does not start. Counted and not read, they are unknown: nothing merges on that.
  const me = self();
  const recon = {};
  const openPrOf = prFinder(repo, cached, {});
  // `given`: its comments are from an earlier listing (`known`, or this loop's own stage's, `since`), so they are not kept as this one's (keptStamp).
  const reread = async (issue, extra = {}, { given = false } = {}) => {
    const n = issue.number;
    try {
      const facts = await readFacts(repo, n, cached, { issue, openPr: (await openPrOf(n)) ?? null, label: inputs.objectiveLabel, holder: me.holder, autoMerge: !!inputs.autoMerge, maxParts: inputs.maxParts, pauseMs: claimPause, reads, blocked: blockedOf(issue, repo.full), ...extra });
      recon[n] = { facts, decision: reconcile(facts) };
      statuses[n] = recon[n].decision.state;
      const stamp = keptStamp(issue, facts.read, { given, listedAt });
      if (stamp) keptReadsOf.set(n, stamp);
    } catch (e) {
      keptReadsOf.delete(n);
      delete recon[n];
      delete statuses[n];
      log(`  #${n}: its facts could not be read (${String(e?.message || e).slice(0, 120)}); left alone this tick`);
      retry(`#${n}'s facts`);
    }
    return recon[n] ?? null;
  };
  // An issue its listing shows with no comments has no record, plan, lease or Pendulum PR yet: its comments are known
  // without a read (#895), as knownFiles (overlap.mjs) already takes them. Later rereads read them, since a pass may
  // have written one since the listing.
  // A few at a time (RELATION_READS); `known`: what a local loop read this tick for an Objective none of its stages
  // has touched since (serve's pendingReviews, #911), taken rather than read again.
  // One its listing shows unchanged since its last read (keptGiven, #996) takes that read rather than read it again, and
  // so does one whose stage runs in this loop (`localSince`: since when it holds its lease, or null), asked at each read:
  // a stage that ended after the listing is read.
  const since = (n) => localSince?.(n) ?? null;
  const readIn = (list) =>
    pooled(list, RELATION_READS, async (issue) => {
      const { read, given } = await tickGiven(repo, keptReadsOf.get(issue.number), issue, cached, { known: known?.get(issue.number), since: since(issue.number) });
      return reread(issue, read, { given });
    });
  await readIn(issues);
  // A narrowed tick reads the rest of this route's Objectives once the Running count is needed (a start), for their
  // states only: no pass acts on them this tick.
  let factsRead = issues;
  let widening = null;
  const widen = () => (widening ??= readIn(readable.filter((i) => !issues.includes(i))).then(() => (factsRead = readable)));
  // Running, as max_concurrent counts it: by the facts of each Objective read, by its state label for one this tick
  // reads nothing of (a local loop's, whose loop draws it).
  const runningNow = () => factsRead.filter((i) => statuses[i.number] === "Running").length + open.filter((i) => !factsRead.includes(i) && labelNames(i).includes(PROJECTION.Running.label)).length;
  wanted = wanted.filter((i) => recon[i.number] && (backend().trigger.routes(i) || adoptable(i)));
  // A project's parent with open sub-issues whose list is to be compared (project.mjs compareDue) compares first: its
  // start does not wait for them, and those of them no stage has worked wait for it.
  await groupJudging(repo, wanted, recon, statuses, { ...opts, dryRun });
  const projectHeld = await projectWaits(repo, wanted, recon, statuses, { ...opts, dryRun, refused: (i) => !!localHeld?.[i.number] || !!localHold?.(i) || twoAccounts(i) });
  /** Draw an Objective's state (reconcile.mjs project): the one write of its label and its card. */
  const draw = (n, state) => (dryRun ? null : project_(repo, n, state, opts, { board: project, card: cards[n], note: log }).then(() => ((cards[n] = PROJECTION[state].column), null), (e) => log(`  #${n}: state: ${String(e?.message || e).slice(0, 120)}`)));
  /** Do a writing action on an Objective under its lease (taken, then released): null when another pass holds it. */
  const under = (n, action, fn) => leasedWrite(n, action, () => withLease(repo, n, { ...me, action }, opts, fn), { retry });
  // An alert that the default branch is red starts its own fix (#1751, red-fix.mjs): one Objective, filed here and picked
  // by a later tick as any other. One whose alerts have all closed before its work began closes, under its lease, on its
  // facts as read then.
  if (inputs.redFixLabels.length && scope.full && !inputs.issue && !dryRun) {
    try {
      const fix = wanted.find(isRedFix);
      const idle = (r) => !!r && !redFixBegun(r, me.holder);
      if (fix && idle(recon[fix.number]) && (await redFixMoot(repo, fix, opts))) {
        const closed = await under(fix.number, "close", async () => idle(await reread(fix)) && (await closeRedFix(repo, fix.number, opts), true));
        if (closed) {
          wanted = wanted.filter((i) => i !== fix);
          statuses[fix.number] = "Done";
          log(`  #${fix.number}: closed: every alert it was filed for closed before its work started`);
        }
      } else await tendRedFixes(repo, { fixLabels: inputs.redFixLabels, objectiveLabel: inputs.objectiveLabel, objectives: listed, actions: readToken0, log }, opts);
    } catch (e) {
      log(`alerts that the default branch is red: ${String(e?.message || e).slice(0, 160)}`);
      retry("the default branch's alerts");
    }
  }
  // The projection is redrawn from the facts on every pass (#803): a state label or a card that no longer shows what
  // reconcile reads (a Blocked Objective a person resumed while every slot is taken) is corrected here, and nothing is
  // written when it already does. A stopped Objective's is the stopped pass's to clear, with its PR, after its grace.
  // A Queued one with an open Blocked-by dependency shows Waiting (#1356), from the relations read above for the
  // starts: no read of its own. A draw between Queued and Waiting changes nothing a pass decides on, so it waits until
  // after the picks are marked Running (waitingDraws, below), and a start never queues behind a batch of them.
  const redraw = (issue, r, state) =>
    project_(repo, issue.number, state, opts, { labels: r.facts.labels, board: project, card: cards[issue.number], note: log }).then(
      () => {
        cards[issue.number] = columnOn(state, project);
        r.facts.labels = [...r.facts.labels.filter((l) => !STATE_LABELS.includes(l)), ...(PROJECTION[state].label ? [PROJECTION[state].label] : [])];
      },
      (e) => log(`  #${issue.number}: state: ${String(e?.message || e).slice(0, 120)}`),
    );
  const waitingDraws = [];
  if (!dryRun) {
    for (const issue of wanted) {
      const r = recon[issue.number];
      if (!r || r.decision.stops || !backend().trigger.tends(issue)) continue;
      const state = shownState(r.decision, issue, r.facts.labels);
      if (drawn({ labels: r.facts.labels, card: cards[issue.number] ?? null, state, board: project })) continue;
      if (waitingDraw(state, r.facts.labels)) waitingDraws.push({ issue, r, state });
      else await redraw(issue, r, state);
    }
  }
  watch.mark("facts");

  // Restart (`pendulum:restart`, lib/stop.mjs): an Objective a person asked to restart from its issue's current text, in
  // any state. Only someone who can push (or a maintainer the workflow names) restarts one: anyone else's label comes off
  // with a comment. A stage of it that may still run (an Actions job, a sandbox lease, a local loop's live lease, in any
  // state: a review's answer pass runs on a Question too) stops itself first (its watch on the issue sees the label);
  // until then the Objective is held, never picked, and no merge or send-back touches it. A stage that has not stopped
  // STOP_GRACE_MS after the label is taken for gone. Then the earlier run's PR is closed, its branch deleted and its plan
  // retired, and it is Queued again, picked like any other below. A restart GitHub refuses before anything is discarded (a
  // branch a ruleset keeps) Blocks it with the fix; one refused later keeps its label and says so once. One on a stopped Objective (no pendulum:objective) waits for the label.
  const restarted = [];
  const restarting = {};
  const restarts = wanted.filter((i) => stopCause(i, inputs.objectiveLabel) === "restart");
  if (restarts.length) {
    // Whether a stage of the Objective may still run: another pass holds its lease, or the lease is unread.
    const mayRun = ({ number: n }) => {
      const lease = recon[n]?.facts.lease;
      return !!lease && (lease.unread || (lease.live && lease.holder !== me.holder));
    };
    for (const issue of restarts) {
      const n = issue.number;
      const ev = await labeledBy(repo, n, RESTART_LABEL, opts).catch(() => undefined);
      if (ev === undefined) {
        restarting[n] = "restarting: its restart's label event is unread; next tick";
        retry(`#${n}'s restart time`);
        continue;
      }
      // Who may restart (mayGo): a person who can push, or a pinned maintainer. A permission read that fails for now is no
      // answer ("unread": the restart waits for the next tick); a Bot or App, a person GitHub does not know (404) or one
      // below write is refused.
      const allowed = dryRun || (await mayGo(ev?.actor));
      if (allowed === "unread") {
        restarting[n] = "restarting: who applied the restart could not be checked; next tick";
        retry(`#${n}'s restart permission`);
        continue;
      }
      if (!allowed) {
        const who = ev?.actor?.login || "someone";
        log(`  #${n}: ${RESTART_LABEL} by ${who}, who cannot push and is no maintainer the workflow names: ignored, the label taken off`);
        const note = restartRefusedNote(n, ev);
        await upsertComment(repo, n, note.key, note.body, opts).catch((e) => log(`  #${n}: restart refusal note: ${String(e?.message || e).slice(0, 120)}`));
        await removeLabel(repo, n, RESTART_LABEL, opts).catch((e) => log(`  #${n}: ${RESTART_LABEL}: ${String(e?.message || e).slice(0, 120)}`));
        issue.labels = (issue.labels || []).filter((l) => (typeof l === "string" ? l : l.name) !== RESTART_LABEL);
        continue;
      }
      const since = ev?.at || new Date().toISOString();
      if (restartWaits(since, Date.now()) && mayRun(issue)) {
        restarting[n] = "restarting: its running stage stops first";
        due(n, "retry", Date.now() + RETRY_WAKE_MS);
        continue;
      }
      if (dryRun) continue;
      if (refusedRestartBlock(recon[n]?.facts.exits.at(-1), ev?.at)) {
        restarting[n] = "Blocked: GitHub refused its restart";
        try {
          // This pass skips it below, so a notice of that Block GitHub refused too is posted here.
          if (blockUnsaid(recon[n].facts.read.comments, n)) await sayBlock(repo, n, inputs.notify, opts);
          await removeLabel(repo, n, RESTART_LABEL, opts);
          issue.labels = (issue.labels || []).filter((l) => (typeof l === "string" ? l : l.name) !== RESTART_LABEL);
        } catch (e) {
          log(`  #${n}: its refused restart: ${String(e?.message || e).slice(0, 120)}`);
          retry(`#${n}'s restart label`);
        }
        await reread(issue);
        continue;
      }
      try {
        const r = await restartObjective(repo, n, { at: since, by: ev?.actor?.login ?? null, project }, opts);
        if (!r.finished) {
          restarting[n] = "restarted by another loop just now";
          continue;
        }
        restarted.push(n);
        // The restart closed its PR unmerged: the issue's line on Pendulum's updates of it, if any, says so (updates.mjs).
        if (r.pr) await endUpdates(repo, n, { prNumber: r.pr }, opts, { log });
        issue.labels = (issue.labels || []).filter((l) => (typeof l === "string" ? l : l.name) !== RESTART_LABEL);
        await reread(issue, { openPr: null });
        log(`  #${n}: restarted from its current text${r.pr ? `; PR #${r.pr} closed` : ""}${r.head ? `; pendulum/${n} deleted at ${r.head.slice(0, 7)}` : ""}`);
      } catch (e) {
        if (e?.code === "restart-refused") {
          // Nothing was discarded: a Block with the fix, and the label off, so the person re-applies it once fixed.
          restarting[n] = "Blocked: GitHub refused its restart";
          log(`  #${n}: ${e.message}`);
          const pr = await findPr(repo, `pendulum/${n}`, opts).catch(() => null);
          const told = await drive(refusedRestartSteps(n), (s) => (s.write === "block" ? applyExit(repo, { maxParts: inputs.maxParts, issue: n, pr, exit: "blocked", reason: e.message, fix: e.fix, cause: "setup", next: "restart", notify: inputs.notify, stage: "restart" }, opts) : removeLabel(repo, n, RESTART_LABEL, opts)));
          if (told) issue.labels = (issue.labels || []).filter((l) => (typeof l === "string" ? l : l.name) !== RESTART_LABEL);
          else retry(`#${n}'s restart`);
          await reread(issue);
          continue;
        }
        restarting[n] = "restarting: the restart did not finish; next tick";
        log(`  #${n}: restart: ${String(e?.message || e).slice(0, 160)}; next tick tries again`);
        retry(`#${n}'s restart`);
        const note = restartStuckNote(n, ev, e, { comments: recon[n]?.facts.read?.comments, notify: inputs.notify });
        if (note) await upsertComment(repo, n, note.key, note.body, opts).catch((x) => log(`  #${n}: restart note: ${String(x?.message || x).slice(0, 120)}`));
      }
    }
  }
  watch.mark("restart");

  // Held (#1467): an Objective already started (a stage paused or lost, a PR in review) with an open Blocked-by
  // dependency, as reconcile reads it from the relations above. It is left as a stop leaves it (act.mjs "hold": its PR
  // a draft out of the merge queue, a `stopped` record), so no pass below reviews, merges, relaunches or resumes it;
  // Queued from then on, it shows Waiting and goes on from its branch and PR by the picks below once every blocker
  // has closed. A stage still running stops itself (its watch on the issue, stop.mjs stopCause "blocked"), and its
  // lease holds this pass until then.
  for (const issue of wanted) {
    const n = issue.number;
    const r = recon[n];
    if (dryRun || !r || restarting[n] || r.decision.action !== "hold" || !backend().trigger.routes(issue)) continue;
    const done = await under(n, "hold", () => act(repo, n, r.facts, r.decision, { stage: "dispatch" }, opts));
    if (done?.action !== "hold") {
      if (done) retry(`#${n}'s hold`);
      continue;
    }
    // The stop drew it Queued: what was read of its labels follows, so the Waiting draw below writes only that label.
    r.facts.labels = r.facts.labels.filter((l) => !STATE_LABELS.includes(l));
    issue.labels = (issue.labels || []).filter((l) => !STATE_LABELS.includes(typeof l === "string" ? l : l.name));
    cards[n] = PROJECTION.Queued.column;
    await reread(issue);
  }

  // Recovery: a trusted activation (Draft removed, or the Objective label applied) after the Objective's newest exit
  // record (its Block, its Question, its delivery) puts it back to its work stage. The go is a fact reconcile reads
  // (reconcile.mjs readFacts, stop.mjs requeuedIn: one permission check for all), so there is nothing to write here:
  // an unauthorized activation gets one comment, and one that cannot be checked waits. A stage of it that still runs
  // (a Question's review) holds its lease, and the go is taken once that is released. An explicit --issue from
  // workflow_dispatch counts as human intent.
  const reset = [];
  // Objectives this pass is waiting on this tick (an unread activation).
  const recoveryWaits = new Set();
  // Each timeline read with the facts, kept for the relaunch pass below (its outage notice and record are on it too).
  const timelines = {};
  // Split parts whose merge was followed this tick: the next part is Queued.
  const nextParts = [];
  const timelineHere = (issue) => keptTimeline(repo, keptReadsOf, issue, cached, () => timelineOf(repo, issue.number, reads), { since: since(issue.number) }).catch(() => null);
  const draftHeld = async (n, events) => {
    const hold = await draftActivationHold(events, n, inputs.objectiveLabel, mayGo);
    if (!hold) return false;
    log(`  #${n}: ${hold}`);
    if (hold !== DRAFT_ACTIVATION_REFUSED) retry(`#${n}'s Draft activation`);
    return true;
  };
  const RESUMABLE = new Set(["Blocked", "Question", "In review"]);
  for (const issue of wanted) {
    const n = issue.number;
    let r = recon[n];
    if (r.facts.events) timelines[n] = r.facts.events;
    if (r.facts.goUnread) {
      recoveryWaits.add(n);
      log(`  #${n}: who requested activation could not be checked; next tick`);
      retry(`#${n}'s activation permission`);
      continue;
    }
    for (const x of r.facts.goRefused) await refuseGo(n, r.facts.events, x, r.decision.state);
    if (r.facts.goRefused.some((x) => x.draft)) recoveryWaits.add(n);
    if (inputs.issue === n && RESUMABLE.has(r.decision.state) && !r.facts.go) r = await reread(issue, { go: new Date(githubNow()).toISOString() });
    if (r?.facts.go && r.decision.action === "start work") reset.push(n);
  }

  // A merged PR outranks every record (#760): its merge is followed whatever the Objective's last exit says (a Block a
  // racing pass wrote, a Question, a wait). A split part that left items queues the next part, or Blocks at max_parts;
  // else the issue is closed as completed if the merge left it open. Its dependents are released as after any merge.
  for (const issue of wanted) {
    const n = issue.number;
    const r = recon[n];
    const d = r.decision;
    if (dryRun || restarting[n] || !(d.action === "next part" || (d.action === "finish" && r.facts.issue.open) || (d.action === "block" && d.followed))) continue;
    const done = await under(n, d.action, () => act(repo, n, r.facts, d, { notify: inputs.notify, stage: "dispatch" }, opts));
    if (!done) continue;
    if (d.action === "next part") nextParts.push(n);
    if (d.action === "finish") issue.state = "closed";
    await reread(issue);
  }

  // A maintainer's answer to a Question (missedAnswer: a person with write access, after the Question was asked;
  // Pendulum's own marked comments are none, so a local loop's, posted as the person's login, never answer) requeues it.
  // With a cloud sandbox the launcher does that on the comment's event (launch.mjs): this pass takes an answer whose
  // launch was lost (an event GitHub dropped, a pending launcher a newer one replaced), past a grace for that launch.
  // On every other route (Actions without a sandbox, a local loop) nothing launches on a comment: this pass is the
  // answer's cue, at the next tick, for a Question asked on the issue: no open PR, or Pendulum's notice since the
  // Question names it asked on the issue (logic.mjs questionFormOf; the plan-time Question). A Question its PR asks
  // waits for the PR's ready mark (review.mjs readyMark): a comment there starts no work beside that mark's review.
  // Only a Question's issue is read here, with conditional reads (`readCache`; GitHub counts no 304).
  // Whether the answer gives a decision is the answer check's (lib/answer-check.mjs): with a gateway key it is
  // judged here: a confident no decision keeps the Question open with one notice, and a decision is recorded for the
  // work stage. This process has no stage harness: without a key the work stage the answer resumes judges it first
  // thing, on its own decider. No version of a comment is judged twice; one judged no decision never resumes it.
  const answered = [];
  let answerCheck = null;
  for (const issue of wanted) {
    if (reset.includes(issue.number) || recoveryWaits.has(issue.number)) continue;
    // A stage of it this local loop runs (a review of its PR marked ready): that stage's end decides.
    const found = await drive(answerSteps({ issue: issue.number, state: statuses[issue.number], held: !!localHeld?.[issue.number], sandbox }), (s) =>
      s.read === "asked"
        ? (recon[issue.number].facts.exits.findLast((x) => x.kind === "question")?.at ?? null)
        : s.read === "pr"
          ? findPr(repo, `pendulum/${issue.number}`, cached)
          : s.read === "comments"
            ? listComments(repo, issue.number, reads)
            : objectiveDecisions(repo, { issue: issue.number, prNumber: s.prNumber }, cached, { quiet: !sandbox }),
    );
    if (found?.retry) retry(`#${issue.number}'s ${found.retry}`);
    if (found?.due) due(issue.number, "answer-grace", found.due);
    if (!found?.decisions) continue;
    const { asked, comments, decisions } = found;
    answerCheck ??= openAnswerCheck({ inputs });
    const screen = await screenAnswer({ check: answerCheck, repo, issue: issue.number, since: asked, comments, decisions, role: decisionRole, label: inputs.objectiveLabel, appId: inputs.appId || process.env.PENDULUM_LOCAL_APP_ID || null, opts, dryRun });
    if (!screen.requeue) {
      // Said when it is judged; a comment judged at an earlier tick keeps it open quietly.
      if (!screen.judged) log(`  #${issue.number}: the Question stays open: ${screen.why}`);
      continue;
    }
    // The answer taken is a record (reconcile.mjs: `answered`), so every later pass reads the Objective as Queued for
    // its answer pass, whenever it is picked.
    if (dryRun) statuses[issue.number] = "Queued";
    else if ((await under(issue.number, "answer pass", () => writeExit(repo, issue.number, { kind: "answered", stage: "dispatch", reason: "a maintainer answered its Question" }, opts))) === null) continue;
    else {
      await reread(issue);
      await draw(issue.number, "Queued");
    }
    answered.push(issue.number);
  }
  if (answered.length) log(`${sandbox ? "answered Questions with no launch since the answer" : "Questions a maintainer answered"}, Queued again: ${answered.map((n) => `#${n}`).join(", ")}`);

  // A Block the repository's own setup or install command made (its record carries `commands`: the digest of the
  // command settings its stage ran with) is resumed by Pendulum itself once those settings have changed (#1392;
  // commands-resume.mjs): the digest is of the settings this tick already read (`inputs`; a local loop gives its
  // stages' own, `commands`), never a timer. The resume is a record, as an answer's is, so every later pass reads the
  // Objective as Queued, and the rule reads those records so each change from one digest to another resumes it at most once. Under
  // the lease the rule is asked again on the records as GitHub has them then: another pass may have resumed it since.
  // A Block of Pendulum's own whose stage's harness never started (its sandbox's launcher stopped first; its record
  // carries `launch`) is resumed the same way, once per Pendulum version (#1393; reconcile.mjs launchResume). So is one
  // made because a fix pass's progress got no judgement (its record carries `unjudged`), once by each other Pendulum
  // version than its writer (#1396; reconcile.mjs unjudgedResume). One rule answers for all three (ownResume), and the
  // record names which (`cause`), whose reason the log line gives (logic.mjs resumeReason).
  const resumedHere = [];
  const resumedFor = {};
  const commandsNow = commands ?? commandsDigest(inputs);
  for (const issue of wanted) {
    const n = issue.number;
    const r = recon[n];
    if (!r || reset.includes(n) || recoveryWaits.has(n) || restarting[n] || r.decision.state !== "Blocked" || r.decision.action !== "nothing") continue;
    const resume = ownResume(r.facts.exits, { commands: commandsNow, version: PENDULUM_VERSION });
    if (!resume) continue;
    if (dryRun) statuses[n] = "Queued";
    else {
      const wrote = await under(n, "resume", async () => {
        const still = ownResume(exitsOf(await listComments(repo, n, { ...opts, fresh: true }), n).records ?? [], { commands: commandsNow, version: PENDULUM_VERSION });
        if (still) await writeExit(repo, n, { ...still, stage: "dispatch" }, opts);
        return !!still;
      });
      if (wrote === null) continue;
      await reread(issue);
      if (!wrote) continue;
      await draw(n, "Queued");
    }
    resumedHere.push(n);
    resumedFor[n] = resume.cause;
  }
  if (resumedHere.length) log(`Blocked, ${resumedHere.map((n) => `#${n} ${resumeReason(resumedFor[n])} (\`${resumedFor[n]}\`)`).join("; ")}`);

  // A Block or a Question on record whose notice never reached the issue (reconcile.mjs blockUnsaid, questionUnsaid): told
  // now, by whichever pass finds it. One whose lease is live is its holder's to tell: a stage posts the notice after the record.
  for (const issue of wanted) {
    const n = issue.number;
    const r = recon[n];
    if (dryRun || !r || restarting[n] || resumedHere.includes(n) || r.decision.action !== "nothing" || r.facts.lease?.live) continue;
    const { state } = r.decision;
    const say = state === "Blocked" && blockUnsaid(r.facts.read.comments, n) ? sayBlock : state === "Question" && questionUnsaid(r.facts.read.comments, n) ? sayQuestion : null;
    if (say && (await under(n, "notice", () => say(repo, n, inputs.notify, opts)))) log(`  #${n}: its ${state === "Blocked" ? "Block" : "Question"} had no notice on the issue; posted now`);
  }

  watch.mark("recovery");
  // A stage that stopped to wait for CI on its branch's head is resumed by the check event; when that event is lost,
  // the sweep names the Objective once its checks are done (launch.mjs re-reads the head and the checks).
  let checkNames = null;
  // The hung bound and the jobs' readings for a PR parked on its checks (#908), once a tick.
  let hangMs = null;
  const hangReads = {};
  const checksFinished = async (n, record) => {
    if (record?.waiting !== "checks" || !record.head) return false;
    const head = await rest(`repos/${repo.full}/git/ref/heads/pendulum/${n}`, opts).then((r) => r?.object?.sha ?? null, () => null);
    if (head !== record.head) return false;
    checkNames ??= inputs.ciChecks.length ? inputs.ciChecks : await requiredChecks(repo, opts).catch(() => []);
    if (!checkNames.length) return false;
    const done = (await checksOn(repo, head, checkNames, opts).catch(() => null))?.done;
    const resume = checksResume(record, { headSha: head, checksDone: done, graceMs: RELAUNCH_GRACE_MS });
    // Done within the grace: the check event's own launch is due first.
    if (done && !resume) due(n, "checks-grace", Date.parse(record.at) + RELAUNCH_GRACE_MS + 1000);
    return resume;
  };
  // A stage that holds its sandbox within a lease: a stage that dies silently frees the Objective when the lease ends.
  const leaseDue = (n, record) => due(n, "lease", leaseWake(record));

  // Stale Running: a Running issue with no worker job alive (a runner kill past the reserve, a crash the
  // catch could not reach) would hold a slot forever. Past a 15-minute grace for the matrix to start, it
  // is Blocked with the reason, and the human re-applies the label as for any Blocked card.
  const readToken = { token: inputs.githubToken || token, cache: opts.cache };
  const vanished = [];
  const paused = [];
  // With a cloud sandbox (PENDULUM_SANDBOX) no work job holds an Objective: its sandbox record does (launch.mjs). A
  // Running Objective with no work start since it became Running lost its launch (an event GitHub dropped, a pending
  // launcher a newer one replaced): past a grace for the launch job to start, the sweep names it again.
  const relaunch = [];
  // The Block for an Objective nothing came back to.
  const blockWait = async (n, { reason, cause }) => {
    const pr = await findPr(repo, `pendulum/${n}`, opts).catch(() => null);
    await under(n, "block", () => applyExit(repo, { maxParts: inputs.maxParts, issue: n, pr, exit: "blocked", reason, cause, notify: inputs.notify, stage: "dispatch" }, opts));
  };
  // In review with its review owed (an open PR, not a draft, labelled pendulum:review-trigger, or unlabelled with a third-party
  // wait record no review has taken up since: third-party-review.mjs): only a local loop runs that review, so it waits
  // as a lost stage does, counted from the later of its delivery's record and the PR's last pendulum:review-trigger label (a
  // re-review owes a new one) or the wait record's last write. A review a loop runs holds the lease, and one a loop
  // lost is reconcile's (its expired lease). True when Blocked.
  const reviewLapsed = async (issue) => {
    const n = issue.number;
    const { facts } = recon[n];
    const entered = facts.exits.at(-1)?.at ?? null;
    if (!entered || facts.lease?.live || facts.lease?.unread) return false;
    if (Date.now() - Date.parse(entered) < claimPause) {
      due(n, "local-pause", Date.parse(entered) + claimPause);
      return false;
    }
    const pr = await findPr(repo, `pendulum/${n}`, opts).catch(() => null);
    if (!pr || pr.draft) return false;
    // Unlabelled: owed only when its review stage ended waiting for a third-party reviewer or for its head's checks (a
    // loop stopped meanwhile: its own ticks put the label back, and none come).
    let waited = null;
    if (!(pr.labels || []).some((l) => l.name === REVIEW_LABEL)) {
      const comments = await listComments(repo, pr.number, opts).catch(() => null);
      if (!comments) {
        retry(`PR #${pr.number}'s comments`);
        return false;
      }
      waited = owedWait({ thirdParty: waitOf(comments, n), checks: checksWaitOf(facts.exits) });
      if (!waited) return false;
    }
    const owed = await objectiveLabeledAt(repo, pr.number, REVIEW_LABEL, opts).then((at) => ({ at }), () => null);
    if (!owed) {
      retry(`PR #${pr.number}'s review label time`);
      return false;
    }
    const since = reviewOwedSince({ entered, waited, owed: owed.at });
    if (since === null) return false;
    if (Date.now() - Date.parse(since) < claimPause) {
      due(n, "local-pause", Date.parse(since) + claimPause);
      return false;
    }
    vanished.push(n);
    statuses[n] = "Blocked";
    if (dryRun) return true;
    await blockWait(n, waitBlock({ what: "In review", pauseText }));
    return true;
  };
  // A stage lost to a network failure on the Action's runners or the cloud sandbox (lib/relaunch.mjs): one that ended on
  // an `outage` (its Block, below) or vanished with no exit (the Running pass) starts its work again on its branch, in
  // the slot it held, at most RELAUNCH_MAX times since a person last started the Objective; then it Blocks. A local loop
  // pauses and resumes its own stages; a stopped or draft Objective is never here (not in `issues`); a restarting one is
  // never relaunched (a vanished one gets the vanished Block, and its restart goes ahead from any state).
  const relaunched = [];
  const relaunchesUsed = [];
  const relaunches = backend().name !== "local";
  // A relaunch spends like a pick: none starts while today's spend has reached daily_usd (it waits for the UTC day, or
  // for a spend that can be read, as a Queued pick does), and none past max_concurrent.
  const spentNow = relaunches ? await spend : null;
  const dayCapped = relaunchCapped(spentNow, inputs.dailyUsd);
  // The lost stages daily_usd held back this tick: noted on their issues with the Queued ones it holds (cap-hold.mjs).
  const relaunchCapHeld = [];
  // The lost stages whose relaunch this tick could not decide (a read it needed failed, a write that failed, a job that
  // may still end): neither held nor released, so a hold note of theirs is left as it is (cap-hold.mjs holdSteps).
  const lostUnsure = new Set();
  const capHold = (n) => {
    if (!dayCapped) return false;
    relaunchCapHeld.push(n);
    if (!spentNow.usageError) due(null, "daily-cap", nextUtcMidnight(now.getTime()));
    log(`  #${n}: its stage was lost; relaunched once daily_usd allows (${spentNow.usageError ? "today's spend unread" : `${spendText({ usd: spentNow.spentToday, unknown: spentNow.unknownToday, byBilling: spentNow.billingToday })} of $${Number(inputs.dailyUsd)}`})`);
    return true;
  };
  // What to do with one lost stage, decided on its timeline (labels and comments): `{relaunch, tries, record}` or
  // `{block, tries}` (relaunchDecision).
  const decideLost = async (issue, events, { lost, key, setup = null }) => {
    const n = issue.number;
    const comments = commentsOf(events);
    return relaunchDecision({ record: relaunchRecordOf(comments, n), start: await personStart(events, comments, inputs.objectiveLabel, goTrust(events, n, mayGo), issue), key, lost, at: new Date().toISOString(), run: process.env.GITHUB_RUN_ID || null, setup });
  };
  // The relaunch: its count recorded first (a relaunch the record does not hold could repeat without end), then a new
  // Running stint. False when a write failed: the next tick tries again, never a Block (that would be a write too).
  const relaunchLost = async (issue, d, lost, held = recon[issue.number]?.facts.lease) => {
    const n = issue.number;
    if (!dryRun) {
      try {
        if (d.record) await writeRelaunchRecord(repo, n, d.record, d.tries, opts);
        // The lost stage's lease goes with the decision on it, and the relaunch is leased as a pick is.
        // (`held`: the lease the decision was made on, a live one whose holder's job ended included.)
        const gone = held;
        if (gone && !gone.unread && gone.holder !== me.holder) await releaseLease(repo, n, gone.holder, opts);
        const took = await takeLease(repo, n, { ...me, action: "start work" }, opts);
        if (!took.ok) throw new Error(took.other ? `${took.other.holder} holds it for ${took.other.action}` : "its lease is unread");
        await draw(n, "Running");
      } catch (e) {
        log(`  #${n}: its relaunch could not be written (${String(e?.message || e).slice(0, 120)}); next tick tries again`);
        retry(`#${n}'s relaunch`);
        lostUnsure.add(n);
        return false;
      }
    }
    relaunched.push(n);
    relaunch.push(n);
    relaunchStage[n] = "work";
    statuses[n] = "Running";
    log(`  #${n}: its stage was lost (${lost === "outage" ? "it ended on its network" : "it vanished with no exit"}); relaunched, ${d.tries} of ${RELAUNCH_MAX}`);
    return true;
  };
  // A stage that ended on its network wrote an `outage` Block (session.mjs outageExit): the issue's newest Blocked notice,
  // written since the Objective last became Running, read from the timeline the recovery pass read above (one it could not
  // read leaves the Objective as it is until a read succeeds). Used up, the dispatcher's own notice says so and mentions
  // the person, whatever the caps.
  if (relaunches) {
    // Counted at the first relaunch it decides (on a narrowed tick, every Objective of this route read first).
    let busy = null;
    for (const issue of wanted) {
      const n = issue.number;
      if (!outageRelaunchable({ local: hasLocalLabel(issue), restarting: !!restarting[n], state: statuses[n] })) continue;
      const events = timelines[n];
      if (!events) {
        retry(`#${n}'s timeline`);
        lostUnsure.add(n);
        continue;
      }
      // Its newest exit record is that Block (cause outage), and the notice is newer than the record before it: a
      // notice from an earlier stint is not taken for a later Block whose own notice never landed.
      const after = outageSince(recon[n].facts.exits);
      if (!after) continue;
      const block = outageBlockOf(commentsOf(events), n, after);
      if (!block) continue;
      if (await draftHeld(n, events)) continue;
      const d = await decideLost(issue, events, { lost: "outage", key: block.key });
      if (!d.block) {
        if (busy === null) {
          await widen();
          busy = runningNow();
        }
        const slot = relaunchSlot({ capped: dayCapped, busy, maxConcurrent: inputs.maxConcurrent });
        if (slot === "cap") {
          capHold(n);
          continue;
        }
        if (slot === "full") {
          log(`  #${n}: its stage ended on its network; relaunched once a slot frees (max_concurrent reached)`);
          continue;
        }
        if (await relaunchLost(issue, d, "outage")) busy += 1;
        continue;
      }
      relaunchesUsed.push(n);
      if (dryRun) continue;
      const pr = await findPr(repo, `pendulum/${n}`, opts).catch(() => null);
      await applyExit(repo, { maxParts: inputs.maxParts, issue: n, pr, ...relaunchUsedBlock(d.tries, inputs.notify) }, opts).catch((e) => {
        log(`  #${n}: the Block could not be written (${String(e?.message || e).slice(0, 120)}); next tick tries again`);
        retry(`#${n}'s Block`);
      });
    }
  }
  // A stage a local loop lost (its lease expired with no exit record since: reconcile.mjs lostLease): paused while that
  // machine's serve may resume it, Blocked as a setup gap once it has been away for the pause.
  for (const issue of wanted) {
    const n = issue.number;
    const { facts, decision: d } = recon[n];
    if (!d.lost || facts.lease.route !== "local" || restarting[n]) continue;
    if (d.action === "wait") {
      paused.push(n);
      if (d.until) due(n, "local-pause", d.until);
    } else if (d.action === "block") {
      vanished.push(n);
      statuses[n] = "Blocked";
      if (!dryRun) await under(n, "block", () => act(repo, n, facts, d, { notify: inputs.notify, stage: "dispatch" }, opts));
    }
  }
  // A runner job's or a sandbox stage's lease that expired with no exit record since (#730): its stage is lost, and
  // what its job or its sandbox record shows says whether it is relaunched or Blocked (lib/relaunch.mjs).
  // A Running Objective no live lease holds besides: a work stage that ended waiting (the sandbox route's check wait).
  // One whose lease is still live is read too on the runners: a holder whose work job GitHub shows ended is gone, and
  // its stage is judged on that tick instead of at the lease's expiry (#528). On the sandbox route a pick's lease no
  // stage has taken yet is read too: its launch is judged by the sandbox record, within the lease.
  const runningIssues = issues.filter((i) => statuses[i.number] === "Running" && recon[i.number] && recon[i.number].facts.lease?.route !== "local" && (!recon[i.number].facts.lease?.live || (recon[i.number].facts.lease.holder !== me.holder && (!sandbox || recon[i.number].facts.lease.action === "start work"))));
  if (runningIssues.length) {
    const live = sandbox
      ? { work: new Set(), finishing: new Set() }
      : await activePendulumJobs(repo, readToken, { strict: true }).catch((e) => {
          log(`live jobs could not be listed (${e.message.slice(0, 120)}); stale Running left alone`);
          retry("live jobs");
          return null;
        });
    const alive = live?.work;
    if (!alive) for (const i of runningIssues) lostUnsure.add(i.number);
    // The runs and jobs the stints' work jobs are read from, once a tick for every Objective (relaunch.mjs stintReads).
    let stintReadsTick = null;
    const runReads = () => (stintReadsTick ??= stintReads(repo, readToken));
    if (alive) {
      for (const issue of runningIssues) {
        // A live job whose final tick step has started: the tick it fires may list it before GitHub marks it completed,
        // so a short wake reads it again just after (a job that ended with the Objective still Running is judged then).
        if (alive.has(issue.number) && live.finishing.has(issue.number) && !deadlines.some((d) => d.kind === "retry")) due(issue.number, "retry", now.getTime() + RETRY_WAKE_MS);
        if (alive.has(issue.number) || relaunched.includes(issue.number)) continue;
        // The issue's timeline, read once for this Objective (its Running time, the relaunch record), and the sandbox
        // record the sandbox route read for it.
        let events;
        const timeline = async () => (events === undefined ? (events = await timelineOf(repo, issue.number, opts).catch(() => null)) : events);
        let boxRecord = null;
        // The stint's lease as this tick read it: its `since` is the stint's start (reconcile.mjs stintOf).
        let lease = recon[issue.number].facts.lease ?? null;
        const early = !!lease?.live;
        if (early && (!relaunches || restarting[issue.number])) continue;
        if (sandbox && backend().trigger.routes(issue)) {
          const read = await recordRead(issue.number);
          if (!read) {
            lostUnsure.add(issue.number);
            continue;
          }
          const { record } = read;
          boxRecord = record;
          boxRecords.set(issue.number, record);
          if (stageHolds(record, Date.now(), inputs.timeoutMinutes * 60_000)) {
            leaseDue(issue.number, record);
            continue;
          }
          if (await draftHeld(issue.number, await timeline())) continue;
          if (record?.waiting === "checks") {
            if (await checksFinished(issue.number, record)) {
              relaunch.push(issue.number);
              relaunchStage[issue.number] = record.stage;
            }
            continue;
          }
          // `since` is GitHub's clock, the record's entries the runners': logic.mjs CLOCK_SKEW_MS.
          const since = stintOf(lease);
          if (since && !launchedSince(record, "work", since)) {
            // A start that failed in this stint is tried again after its pause (the third failure Blocks, in the
            // launcher); one that never ran gets the grace for its own launch first.
            const settled = await settleMarkers(issue.number, record, since);
            if (settled.unread) {
              await blockUnreadLaunch(issue, settled.unread, "work");
              continue;
            }
            boxRecords.set(issue.number, settled.record);
            if (transientHold(settled.record, since)) vendorHeld.push({ n: issue.number, at: refusalStreakAt(settled.record, since), flight: settled.flight !== null });
            relaunchStage[issue.number] = "work";
            // A launch whose job GitHub still lists queued or running is in flight (it may wait for a runner, or threw
            // before it could record anything): it is not named again before its marker turns into an outcome.
            const next = relaunchAfter(settled, since, Date.now(), { grace: "launch-grace", failed: issue.number === failedLaunch });
            if (next.relaunch) relaunch.push(issue.number);
            else due(issue.number, next.due, next.at);
            continue;
          }
        }
        // A sandbox launch under a live lease is the record's to judge, above.
        if (early && sandbox) continue;
        // Only a stage lost with its lease is judged further: one that recorded its end waits for what it waits on.
        if (!early && !recon[issue.number].decision.lost) continue;
        const since = stintOf(lease);
        if (!since) continue;
        // The issue's timeline (a person's start, the relaunch record): unread is no answer, the next tick reads again.
        if (!(await timeline())) {
          log(`  #${issue.number}: its timeline is unread; left alone this tick`);
          retry(`#${issue.number}'s timeline`);
          lostUnsure.add(issue.number);
          continue;
        }
        if (await draftHeld(issue.number, events)) continue;
        const local = hasLocalLabel(issue);
        // The stint's work job on the runners (relaunch.mjs stintWorkJob), read at most once a tick for this Objective:
        // by the early judgement below or by the relaunch decision after it, and only once one of them needs it. The
        // lease's holder names its run (the dispatcher's that picked or relaunched it). Runs and jobs are read once a
        // tick for all Objectives (stintReads).
        let stintJob;
        const workJob = async () => {
          if (stintJob !== undefined) return stintJob;
          const own = holderRun(lease);
          stintJob = await stintWorkJob(repo, issue.number, since, readToken, { run: own ?? relaunchRun(relaunchRecordOf(commentsOf(events), issue.number)), only: !!own, reads: runReads() }).catch(() => null);
          return stintJob;
        };
        if (early) {
          // The lease is live, so its holder may still run. On the runners a holder whose work job already ended
          // (cancelled, or gone with no exit: GitHub's jobs API says completed, after the stint began) is gone, and is
          // judged now, on the tick that job's last step fires. The Objective's facts are read again first (a job that
          // wrote its exit and ended after this tick read them is not judged on the older read): still Running, under
          // the same lease, with no exit record since. A stint with no such job (not shown yet, queued, running, its
          // read failed) waits for the lease to expire, and the wake at its expiry judges it then.
          if (!jobEndedInStint(await workJob(), since)) {
            due(issue.number, "job-grace", lease.expires + 1000);
            continue;
          }
          const fresh = await reread(issue);
          if (!fresh) {
            lostUnsure.add(issue.number);
            continue;
          }
          if (fresh.decision.state !== "Running" || fresh.decision.action !== "wait" || !stintUnended(fresh, lease, "work")) {
            log(`  #${issue.number}: its work job ended, but its facts no longer show that stint Running with no exit record; left alone this tick`);
            continue;
          }
          lease = fresh.facts.lease;
          log(`  #${issue.number}: its work job ended (${String(stintJob.conclusion ?? "no conclusion").slice(0, 40)}) with the Objective still Running under its lease; judged now`);
        }
        // A runner job or sandbox stage gone with no exit (its runner or sandbox could not report): relaunched first,
        // unless it left a sign its network was not what ended it (relaunch.mjs endedNotLost: a cancelled job, a step
        // that failed before Pendulum's own, a sandbox stage that recorded its end).
        // The decision and the day's cap come first, so a held one costs no Actions reads (the job token's hourly budget).
        let note = "";
        let notLost = null;
        if (relaunches && !local && !restarting[issue.number]) {
          const n = issue.number;
          const d = await decideLost(issue, events, { lost: "vanished", key: stintKey(since) });
          if (d.block) note = relaunchedNote(d.tries);
          else if (capHold(n)) continue;
          else {
            const job = sandbox ? null : await workJob();
            // A failed step after GitHub's set-up is placed against Pendulum's own step in the workflow file at the job's commit.
            const workStep = needsWorkStep(job) ? await stintWorkStep(repo, job, opts) : null;
            if (needsWorkStep(job) && workStep === null) log(`  #${n}: its work job failed at step "${String(job.steps?.find((x) => x?.conclusion === "failure")?.name ?? "").slice(0, 120)}", but its workflow file at ${String(job.head_sha ?? "its commit").slice(0, 12)} could not be read or names no Pendulum work step, so that step cannot be placed: taken as lost`);
            notLost = endedNotLost({ record: boxRecord, job, workStep });
            // One set-up failure may pass (a 5xx on the checkout, a runner not acquired): relaunched once, its step on the
            // record; the same step failing again on the relaunch's job is a set-up that fails every time, and Blocks.
            const comments = commentsOf(events);
            if (notLost?.by === "setup" && !setupAgain(relaunchRecordOf(comments, n), await personStart(events, comments, inputs.objectiveLabel, goTrust(events, n, mayGo), issue), notLost)) {
              log(`  #${n}: its work job failed in set-up${notLost.step ? ` (step "${notLost.step}")` : " (GitHub never started it)"}, the first time at that step; relaunched once to tell a passing failure from one that fails every time`);
              await relaunchLost(issue, await decideLost(issue, events, { lost: "vanished", key: stintKey(since), setup: notLost }), "vanished", lease);
              continue;
            }
            if (notLost) log(`  #${n}: ${notLost.by === "sandbox" ? "its sandbox stage recorded its end" : notLost.by === "cancelled" ? "its work job was cancelled" : `its work job failed in set-up${notLost.step ? ` (step "${notLost.step}")` : ""}`}; not a network loss, so not relaunched`);
            else {
              await relaunchLost(issue, d, "vanished", lease);
              continue;
            }
          }
        }
        // The Block is reconcile's, from the facts with what the job showed: a stage lost with its lease, not relaunched.
        const end = notLostBlock(notLost, note);
        const lostNow = reconcile({ ...recon[issue.number].facts, lease: { ...lease, live: false }, lost: { relaunch: false, cause: end.cause, reason: end.reason } });
        if (lostNow.action !== "block") continue;
        vanished.push(issue.number);
        statuses[issue.number] = lostNow.state;
        if (dryRun) continue;
        // A holder whose job ended is gone: its lease goes with the decision on it, so the Block can be written.
        if (early) await releaseLease(repo, issue.number, lease.holder, opts);
        await blockWait(issue.number, { reason: lostNow.reason, cause: lostNow.cause });
      }
    }
  }

  watch.mark("running");
  // Integration failures go back to the worker: with a merge queue, a PR the queue evicted as
  // conflicting; without one, a PR that fell behind or conflicts after other PRs merged, which strict required checks
  // refuse and nothing updates. The worker rebases, revalidates and pushes, and records the rebased head as the one to
  // merge. Each new base is a new send-back; it Blocks only when rebasing cannot progress or at the bound
  // (logic.mjs staleDecision). Every other In-review PR gets the merge pass. The merge, the branch update and the
  // send-back each go in the merge order (overlap.mjs orderSteps, act.mjs): a sibling ahead that still moves holds
  // the one it conflicts with, and every one where the default branch requires up-to-date branches with no merge queue.
  const sentBack = [];
  const updated = [];
  const merged = [];
  // The In-review Objectives whose PR this tick merged (merged holds the queued ones too).
  const landed = [];
  // PRs the merge pass left in the merge queue: the queue-watch job reads them until each merges or leaves.
  const queueWatch = [];
  // PRs whose third-party wait ended this tick: their review label went back on.
  const thirdPartyResumed = [];
  // The Objectives whose review label this tick put back once their required checks ended (#1526).
  const checksResumed = [];
  // A review stage lost the same way (#730): its lease expired with no exit record since, on the runners or a sandbox,
  // with its PR still open and ready. No review job of it alive (its sandbox record holding nothing), it is relaunched
  // by the rule a lost work stage has (relaunch.mjs relaunchDecision: RELAUNCH_MAX since a person last started the
  // Objective, the day's cap), then Blocked. The relaunch is the review's own cue again: its label taken off and put
  // back on the PR (the event that starts a review job), or the launch named again on the sandbox route.
  const lostReviews = relaunches ? wanted.filter((i) => recon[i.number]?.decision.lost && ["review", "start review"].includes(recon[i.number].facts.lease.action) && recon[i.number].facts.lease.route !== "local" && !restarting[i.number]) : [];
  // On the runners a job's state is a fact read at once: a review under a live lease whose job GitHub shows ended
  // with no exit record is judged on this tick, never at the lease's expiry (relaunch.mjs reviewLost).
  // A review job that never took a lease (#730: it died before its start, or never started) leaves none to expire. Its
  // anchor is its cue: the PR's review label as last put on, or the record of the wait that ended.
  const unbegunAt = {};
  if (relaunches && !sandbox) {
    for (const i of wanted) {
      const r = recon[i.number];
      if (!r || restarting[i.number] || relaunched.includes(i.number) || lostReviews.includes(i)) continue;
      if (reviewLeased(r)) {
        lostReviews.push(i);
        continue;
      }
      if (!reviewUnbegun(r)) continue;
      const labelled = r.facts.pr.review ? await objectiveLabeledAt(repo, r.facts.pr.number, REVIEW_LABEL, opts).catch(() => undefined) : null;
      if (labelled === undefined) {
        retry(`PR #${r.facts.pr.number}'s review label`);
        lostUnsure.add(i.number);
        continue;
      }
      unbegunAt[i.number] = [labelled, r.decision.resumes ? r.facts.exits.at(-1)?.at : null].filter(Boolean).sort().at(-1) ?? r.facts.exits.at(-1)?.at;
      lostReviews.push(i);
    }
  }
  if (lostReviews.length) {
    const live = sandbox
      ? { review: new Set() }
      : await activePendulumJobs(repo, { token: inputs.githubToken || token, cache: opts.cache }, { strict: true }).catch((e) => {
          log(`live jobs could not be listed (${e.message.slice(0, 120)}); lost reviews left alone`);
          retry("live jobs");
          return null;
        });
    if (!live) for (const i of lostReviews) lostUnsure.add(i.number);
    const reviewReads = stintReads(repo, readToken);
    for (const issue of live ? lostReviews : []) {
      const n = issue.number;
      let { facts } = recon[n];
      if (live.review.has(n)) continue;
      if (!sandbox) {
        const held = facts.lease;
        const run = held?.live && held.action === "review" ? holderRun(held) : null;
        const job = run ? await reviewReads.jobsOf(run).then((jobs) => jobs.find((j) => j.name === `review (pendulum/${n})`) ?? null, () => null) : null;
        const verdict = reviewLost({ lease: held, job, anchor: unbegunAt[n], now: Date.now() });
        if (verdict !== "lost") {
          due(n, "job-grace", verdict.wait);
          lostUnsure.add(n);
          continue;
        }
        if (held?.live) {
          // Read again first: a job that wrote its exit and ended after this tick's read is not judged on the older one.
          const fresh = await reread(issue);
          if (!fresh) lostUnsure.add(n);
          const now_ = fresh?.facts.lease;
          if (!stintUnended(fresh, held, "review") || fresh.facts.exits.length !== facts.exits.length) continue;
          // Its holder is gone, whatever its lease's last renewal says.
          facts = { ...fresh.facts, lease: { ...now_, live: false } };
          log(`  #${n}: its review job ended${job ? ` (${String(job.conclusion ?? "no conclusion").slice(0, 40)})` : " (it never showed)"} with no exit record; judged now`);
        }
      }
      if (sandbox) {
        const read = await recordRead(n);
        if (!read) {
          lostUnsure.add(n);
          continue;
        }
        if (stageHolds(read.record, Date.now(), inputs.timeoutMinutes * 60_000)) {
          leaseDue(n, read.record);
          continue;
        }
      }
      timelines[n] ??= await timelineOf(repo, n, reads).catch(() => null);
      const events = timelines[n];
      if (!events) {
        retry(`#${n}'s timeline`);
        lostUnsure.add(n);
        continue;
      }
      if (await draftHeld(n, events)) continue;
      // A review of a PR that conflicts with its base is not relaunched (#1471): GitHub starts no review job for one, so
      // the relaunch would only spend a try. Its dead job's lease released, the In-review pass below sends it back for
      // its rebase (reconcile.mjs lostLease). The PR as GitHub has settled it: a listing carries no mergeable state.
      const settled = await getPrSettled(repo, facts.pr.number, opts).catch(() => null);
      if (!settled) {
        retry(`PR #${facts.pr.number}`);
        lostUnsure.add(n);
        continue;
      }
      if (settled.mergeable_state === "dirty") {
        if (!dryRun && recon[n].facts.lease?.live) {
          try {
            await releaseLease(repo, n, facts.lease.holder, opts);
            await reread(issue);
          } catch (e) {
            log(`  #${n}: its lost review's lease could not be released (${String(e?.message || e).slice(0, 120)}); next tick tries again`);
            retry(`#${n}'s lease`);
          }
        }
        continue;
      }
      const d = await decideLost(issue, events, { lost: "vanished", key: stintKey(facts.lease?.since ?? unbegunAt[n]) });
      if (!d.block) {
        if (capHold(n)) continue;
        if (!dryRun) {
          try {
            if (d.record) await writeRelaunchRecord(repo, n, d.record, d.tries, opts);
            if (facts.lease) await releaseLease(repo, n, facts.lease.holder, opts);
            // The relaunch is leased as a pick is: a job that never begins lets this lease expire, and is read as lost again.
            const took = await takeLease(repo, n, { ...me, action: "start review" }, opts);
            if (!took.ok) throw new Error(took.other ? `${took.other.holder} holds it for ${took.other.action}` : "its lease is unread");
            if (!sandbox) {
              await removeLabel(repo, facts.pr.number, REVIEW_LABEL, opts);
              await addLabels(repo, facts.pr.number, [REVIEW_LABEL], opts);
            }
          } catch (e) {
            log(`  #${n}: its review's relaunch could not be written (${String(e?.message || e).slice(0, 120)}); next tick tries again`);
            retry(`#${n}'s relaunch`);
            lostUnsure.add(n);
            continue;
          }
        }
        relaunched.push(n);
        if (sandbox) {
          relaunch.push(n);
          relaunchStage[n] = "review";
        }
        log(`  #${n}: its review stage was lost (it vanished with no exit); relaunched, ${d.tries} of ${RELAUNCH_MAX}`);
        continue;
      }
      const reason = `its review stage ${facts.lease ? "vanished with no exit record" : "never began"}${relaunchedNote(d.tries)}`;
      const lostNow = facts.lease ? reconcile({ ...facts, lost: { relaunch: false, cause: "pendulum", reason } }) : { state: "Blocked", action: "block", cause: "pendulum", reason };
      if (lostNow.action !== "block") continue;
      vanished.push(n);
      statuses[n] = lostNow.state;
      if (!dryRun) await blockWait(n, { reason: lostNow.reason, cause: lostNow.cause });
    }
  }
  // PRs whose account-label wait ended this tick: their review label went back on.
  const accountResumed = [];
  // The default branch's head and check runs a base wait reads (base-wait.mjs), once a tick per branch.
  const baseReads = new Map();
  // What the Objectives waiting on a red of the commands know of the default branch's heads, and the checks of them
  // going (base-wait.mjs baseChecks, #1124): one stage per head checks it for all of them.
  const baseChecked = baseChecks();
  // Each In-review Objective's open PR (null for none) as this pass read it.
  const prsSeen = {};
  const queue = await hasMergeQueue(repo, reads)
    .catch((e) => (reads === opts ? Promise.reject(e) : hasMergeQueue(repo, opts)))
    .catch(() => true);
  // Whether the default branch requires up-to-date branches (github.mjs strictUpToDate), read once a tick with no merge
  // queue: the merge order's turns. Unread, each merge pass and branch update reads it again itself.
  const strict = queue ? false : await strictUpToDate(repo, reads).catch(() => undefined);
  // The open issues that say the default branch is red (#1242, red-hold.mjs), each with what cites it, read at the tick's
  // first merge pass that asks and then kept for the tick: one timeline read per red issue a tick, not one per PR. A
  // failed read is made again by the next pass that asks.
  let redsTick = null;
  const redIssues = () => (redsTick ??= redIssuesCited(repo, inputs.redLabels, opts).catch((e) => ((redsTick = null), Promise.reject(e))));
  // The merge order's reads of this tick (overlap.mjs orderIO `memo`): the one listing of open PRs, the issues as listed,
  // and each Objective's comments as its facts read them; what the tick writes is laid over them.
  const listedBy = new Map(listed.map((i) => [i.number, i]));
  const memo = { openPrs: () => openPrOf.all(), issue: (n) => listedBy.get(n), comments: (n) => recon[n]?.facts.read?.comments };
  // How many order notes the tick has ended so far (overlap.mjs orderReleases): one ended while a PR waited wakes it.
  const releasedBefore = orderReleases();
  // The tick's trial merges of PR heads (overlap.mjs siblingTrials), against the default branch as read at the first one.
  let trialsTick = null;
  const trialsOf = () => (trialsTick ??= siblingTrials(repo, opts));
  // The Objectives the merge order holds this tick (a merge, a branch update or a send-back's rebase).
  const orderHeld = [];
  // The Objectives those wait for.
  const heldOn = {};
  // Each send-back's place in the rebase_limit window (act.mjs `sendBack`), by Objective: serve names its rebase by it.
  const sendBacks = {};
  // What the merge pass decided and did on each PR it came to, for the status its PR shows (reconcile.mjs prStatus).
  const prDone = {};
  // Their notices not on the PR yet, by Objective (act.mjs `deferNotice`): each is posted as its rebase starts (#1642).
  const notices = {};
  try {
    let liveJobs = null;
    // The fallback bound and the step history, read once for this tick's merge pass (as the queue watch reads them once
    // for its watch). Actions are read with the job token (actions: read), which the App has not.
    let hungMs = null;
    // The queue's own check timeout (minutes, null when unread), read once per tick with the bound it sets.
    let queueTimeout;
    const cache = {};
    // Each In-review Objective's own reads, made a few at a time before the loop (#911): its timeline, its open PR, that
    // PR settled and its rebase markers. They read only that Objective's issue and PR, so none waits on another's; the
    // loop below then decides and writes one Objective at a time, in order, as before (a merge pass still sees the queue
    // entries the passes before it made). As many at once as the relation reads, for the same cause (GitHub's secondary
    // rate limit on concurrent requests). A read that throws is made again in the loop, which says it, and so is every
    // read after a PR of this tick merged (landed).
    const owed = (issue) => backend().trigger.routes(issue) && !restarting[issue.number] && statuses[issue.number] === "In review" && !!recon[issue.number];
    const pre = new Map();
    const owing = issues.filter(owed);
    // Which PRs are as a loop's last tick read them (getPrSettled `now`): one query for all, asked only with a cache an
    // earlier tick may have filled. Unread, each PR is read.
    const prsNow = readCache && owing.length ? await openPrStates(repo, { ...opts, noRateWait: true }).catch(() => new Map()) : new Map();
    await pooled(owing, RELATION_READS, async (issue) => {
      try {
        timelines[issue.number] ??= await timelineHere(issue);
        // The open PR as the tick's one listing has it (prFinder); one merged or closed since is no open PR.
        let prRead = true;
        let open = await openPrOf(issue.number).catch(() => ((prRead = false), null));
        const pr = open ? await getPrSettled(repo, open.number, opts, { now: prsNow.get(open.number) }).catch(() => null) : null;
        if (pr && pr.state !== "open") open = null;
        const marks = open ? await rebaseMarkers(repo, { issue: issue.number, pr, objectiveLabel: inputs.objectiveLabel, events: timelines[issue.number] ?? undefined }, opts) : null;
        pre.set(issue.number, { prRead, open, pr, marks });
      } catch {
        // Read again in the loop, where a failure is said.
      }
    });
    const reviewLabelled = (pr) => (pr?.labels || []).some((l) => (typeof l === "string" ? l : l.name) === REVIEW_LABEL);
    for (const [n, got] of pre) if (got.marks) baseChecked.note({ issue: n, wait: got.marks.baseWait, check: got.marks.baseCheck, reviewing: reviewLabelled(got.pr) });
    for (const issue of issues) {
      // One Objective whose read or decision throws is said and read again next tick; the rest of the tick goes on.
      try {
        // A pendulum:local Objective in review whose review a local loop owes gets a Running one's day, on any route's tick.
        if (hasLocalLabel(issue) && !localHeld?.[issue.number] && statuses[issue.number] === "In review" && (await reviewLapsed(issue))) continue;
        // Send-backs follow routing too: a pendulum:local PR is its local loop's to rebase, the rest the Action's.
        if (!backend().trigger.routes(issue)) continue;
        // A restart waiting for its stage to stop: nothing merges, updates or sends it back meanwhile.
        if (restarting[issue.number]) continue;
        if (statuses[issue.number] !== "In review" || !recon[issue.number]) continue;
        timelines[issue.number] ??= await timelineHere(issue);
        if (await draftHeld(issue.number, timelines[issue.number])) continue;
        // Prefetched before any merge: once a PR of this tick has merged, the default branch moved, and what was read
        // against the old one (a rebase marker's `stuck`, a PR's mergeable state) is read again.
        const got = prefetched(pre, issue.number, landed);
        let prRead = got ? got.prRead : true;
        const open = got ? got.open : await findPr(repo, `pendulum/${issue.number}`, opts).catch(() => ((prRead = false), null));
        // Read once this tick: the sibling ordering below takes it rather than read it again (overlap.mjs prFinder).
        if (prRead) prsSeen[issue.number] = open;
        // No open PR: a merged one is followed by the pass above, on the next read of its facts.
        if (!open) continue;
        const pr = got?.marks ? got.pr : await getPrSettled(repo, open.number, opts).catch(() => null);
        // A send-back marker names the head it saw. One whose head is still the PR's head produced no push (the
        // worker job never ran, or died), so it is no rebase toward the bound; the issue is sent again.
        // A human recovery (re-applying pendulum:objective) starts the count over (session.mjs rebaseMarkers).
        const marks = got?.marks ?? (await rebaseMarkers(repo, { issue: issue.number, pr, objectiveLabel: inputs.objectiveLabel }, opts));
        const { recent, already, since, record, stuck, unread, wait, accountWait, baseWait, baseCheck } = marks;
        // This PR's trial merges, in the tick's mirror: its own bound (overlap.mjs TrialCap), never shared with the others.
        let trialScope = null;
        const trialsOfPr = () => (trialScope ??= trialsOf().scope());
        const reviewing = reviewLabelled(pr);
        // A review stage that ended only waiting for the required checks on its head (#908: a slot is held only by a stage
        // doing work): its PR is left as it is until those checks end, its head moves or the stage's deadline passes
        // (checksWaitResume); then the review label goes back on and a review stage takes it up, which merges on green
        // or gives a red its fix pass. A check's end ticks this job by its event (check_suite, workflow_run).
        // A review label put on since the wait was written is a review stage that took it up and has not written its exit:
        // the wait is not read as live then (its time is read only for a PR parked on its checks).
        const parked = !reviewing && checksWaitOf(recon[issue.number]?.facts?.exits);
        const labelledAt = parked ? await objectiveLabeledAt(repo, open.number, REVIEW_LABEL, opts).catch(() => undefined) : null;
        if (labelledAt === undefined) {
          retry(`PR #${open.number}'s review label time`);
          continue;
        }
        const checksWait = parked ? checksWaitOf(recon[issue.number].facts.exits, { labelledAt }) : null;
        if (parked && !checksWait) continue;
        if (checksWait) {
          const head = pr?.head?.sha ?? open.head?.sha ?? null;
          checkNames ??= inputs.ciChecks.length ? inputs.ciChecks : await requiredChecks(repo, opts).catch(() => []);
          const on = head === checksWait.sha && checkNames.length ? await checksOn(repo, head, checkNames, opts).catch(() => null) : null;
          // The bounds the stage's own wait had: a required check that made no progress (hangsOn, with the merge queue
          // rule's check timeout as the stage reads it), read only while one is running.
          hangMs ??= checkHungMs(await queueCheckTimeout(repo, opts).catch(() => null));
          const hung = on?.pending?.length ? ((await hangsOn(repo, head, { names: checkNames, headAt: new Date(checksWait.at ?? Date.now()).toISOString(), hungMs: hangMs, actionsToken: backend().name === "local" ? null : inputs.githubToken || token, cache: hangReads }, opts).catch(() => [])).length > 0) : false;
          // A PR made conflicting meanwhile (a sibling merged) keeps its head, and checks that never started stay missing:
          // the review stage takes it up, which gives the conflict to the send-back (GitHub's settled `mergeable`).
          const resume = checksWaitResume({ wait: checksWait, head, done: on?.done ?? false, conflict: pr?.mergeable === false, hung, missing: !!on?.missing?.length });
          if (!resume) {
            if (checksWait.at !== null && on?.missing?.length) due(issue.number, "checks", checksWait.at + CHECKS_APPEAR_MS + WAKE_SLACK_MS);
            if (checksWait.until !== null) due(issue.number, "checks", checksWait.until + WAKE_SLACK_MS);
            continue;
          }
          if (dryRun) continue;
          try {
            await addLabels(repo, open.number, [REVIEW_LABEL], opts);
            checksResumed.push(issue.number);
            log(`  #${issue.number}: PR #${open.number}: ${{ head: `its head moved from ${checksWait.sha.slice(0, 7)}`, conflict: "it conflicts with the default branch", hung: "a required check made no progress", missing: "a required check never started", done: `the required checks on ${checksWait.sha.slice(0, 7)} ended`, deadline: `the wait for the required checks on ${checksWait.sha.slice(0, 7)} reached its stage's deadline` }[resume]}; the review label is back on`);
          } catch (e) {
            log(`  #${issue.number}: the review label could not be put back (${String(e.message).slice(0, 120)}); the next tick tries again`);
            retry(`#${issue.number}'s review label`);
          }
          continue;
        }
        // A review stage that ended waiting for a third-party reviewer (third-party-review.mjs): its PR is left as it is
        // (no merge pass, no update, no send-back) until that review of the head exists or the bound passes; then the
        // review label goes back on, which starts the review stage again on this route (the review job, a sandbox launch,
        // serve's review). The bound's end is a wake of its own; the reviewer's review ticks this job by its event.
        const waiting = !reviewing ? await waitState({ repo, issue: issue.number, pr, wait, opts, now: Date.now(), reads: thirdPartyReads }) : null;
        if (waitReadHold({ unread, reviewing, named: inputs.thirdPartyReviewers })) {
          retry(`PR #${open.number}'s comments`);
          continue;
        }
        if (waiting?.resume) {
          if (dryRun) continue;
          try {
            await addLabels(repo, open.number, [REVIEW_LABEL], opts);
            thirdPartyResumed.push(issue.number);
            log(`  #${issue.number}: PR #${open.number}: ${{ reviewed: `${wait.logins.join(", ")} reviewed ${wait.sha.slice(0, 7)}`, deadline: `the third-party wait for ${wait.logins.join(", ")} has passed its bound`, head: `its head moved from ${wait.sha.slice(0, 7)} during the third-party wait` }[waiting.resume]}; the review goes on`);
          } catch (e) {
            log(`  #${issue.number}: the review label could not be put back (${String(e.message).slice(0, 120)}); the next tick tries again`);
            retry(`#${issue.number}'s review label`);
          }
          continue;
        }
        if (waiting?.waiting) {
          due(issue.number, "third-party", waiting.until + WAKE_SLACK_MS);
          if (waiting.unread) retry(`PR #${open.number}'s review label time`);
          continue;
        }
        // A stage that ended waiting for the default branch (base-wait.mjs, #727: every failing job failed the same way
        // there): its PR is left as it is (no merge pass, no update, no send-back) until those jobs pass on the default
        // branch's head, read conditionally each tick; then its red is refreshed and the review label goes back on.
        // One for local validation commands (#1103) is read against the default branch's head once it has moved: one
        // waiting Objective's stage checks that head for all of them, and the rest wait on while it fails them the same
        // way (`adopt`) or go on at once when it does not (#1124, baseChecks).
        if (pr) baseChecked.note({ issue: issue.number, wait: baseWait, check: baseCheck, reviewing });
        const baseWaiting = !reviewing && baseWait && pr ? await baseWaitState({ repo, pr, wait: baseWait, opts, actionsToken: inputs.githubToken || token, reads: baseReads, checks: baseChecked }) : null;
        const checking = () => baseChecked.started({ issue: issue.number, branch: baseWait.branch, sha: baseWaiting.tip, jobs: baseWaiting.check.jobs });
        if (baseWaiting?.adopt) {
          log(`  #${issue.number}: PR #${open.number}: waiting for ${baseWait.branch}: ${baseWaiting.why}; its wait moves to ${baseWaiting.adopt.slice(0, 7)}, with no stage`);
          if (!dryRun) await adoptBaseWait({ repo, issue: issue.number, pr, wait: baseWait, tip: baseWaiting.adopt, opts }).catch((e) => (log(`  #${issue.number}: its wait could not be moved to ${baseWaiting.adopt.slice(0, 7)} (${String(e?.message || e).slice(0, 120)}); the next tick tries again`), retry(`PR #${open.number}'s wait for ${baseWait.branch}`)));
          continue;
        }
        if (baseWaiting?.resume) {
          if (dryRun) {
            if (baseWaiting.check) checking();
            continue;
          }
          try {
            // Its update-branch goes through the merge order, as every branch update does (act.mjs ordered).
            const order = () => ordered(repo, issue.number, { pr: prFact(pr), autoMerge: !!inputs.autoMerge, queue }, { prData: pr, merge: { queue, strict, trials: trialsOfPr, memo, tends: tendedHere, objectiveLabel: inputs.objectiveLabel } }, "merge", opts);
            const back = await resumeBaseWait({ repo, issue: issue.number, pr, wait: baseWait, state: baseWaiting, opts, actionsToken: inputs.githubToken || token, ordered: order, notify: inputs.notify, check: baseCheck });
            if (back.resumed && baseWaiting.check) checking();
            if (!back.resumed) {
              log(`  #${issue.number}: PR #${open.number}: still waiting: ${back.why}`);
              // Held by the merge order: a holder that stops later this tick wakes it (orderReleases); unread, a retry.
              const why = orderWaitOf(back);
              if (why === "held") orderHeld.push(issue.number);
              if (why === "retry") retry(`#${issue.number}'s merge order`);
              continue;
            }
            log(`  #${issue.number}: PR #${open.number}: ${baseWaiting.resume === "head" ? `its head moved from ${baseWait.head.slice(0, 7)} during the wait for ${baseWait.branch}` : baseWaiting.resume === "moved" ? `${baseWait.branch}'s head moved from ${baseWait.sha.slice(0, 7)}, where ${baseWait.jobs.join(", ")} failed${baseWaiting.why ? ` (${baseWaiting.why})` : ""}` : baseWaiting.resume === "reread" ? `${baseWaiting.why}, so the red is not ${baseWait.branch}'s to wait on` : `${baseWait.jobs.join(", ")} pass on ${baseWait.branch}'s head again`}; the review goes on`);
          } catch (e) {
            log(`  #${issue.number}: the review label could not be put back after the wait for ${baseWait.branch} (${String(e.message).slice(0, 120)}); the next tick tries again`);
            retry(`#${issue.number}'s review label`);
          }
          continue;
        }
        if (baseWaiting?.waiting) {
          log(`  #${issue.number}: PR #${open.number}: waiting for ${baseWait.branch}: ${baseWaiting.why}`);
          if (baseWaiting.unread) retry(`PR #${open.number}'s wait for ${baseWait.branch}`);
          continue;
        }
        // A review waiting on two account labels (lib/account-wait.mjs, #267): its label goes back once one account label or
        // none is left; meanwhile nothing else runs on the PR.
        if (!reviewing && accountWait && !dryRun) {
          let how = "waiting";
          try {
            // The review label's latest time on the PR: a record older than it is stale (account-wait.mjs).
            const labelledAt = await objectiveLabeledAt(repo, open.number, REVIEW_LABEL, opts);
            how = await accountWaitResume({ repo, pr: open.number, wait: accountWait, labels: issue.labels, labelledAt, opts });
          } catch (e) {
            log(`  #${issue.number}: the account wait on PR #${open.number} could not be settled (${String(e.message).slice(0, 120)}); the next tick tries again`);
            retry(`#${issue.number}'s review label`);
            continue;
          }
          if (how === "resumed") {
            accountResumed.push(issue.number);
            log(`  #${issue.number}: PR #${open.number}: one account label or none is left; the review goes on`);
            continue;
          }
          if (how === "waiting") {
            log(`  #${issue.number}: PR #${open.number}: its review waits until one account label is left`);
            // A wait on a person: Pendulum no longer drives the PR, so no sibling waits for it in the merge order.
            await endDrive(repo, issue.number, opts, { memo, log });
            continue;
          }
          // Stale: removed, and the PR is handled as any In-review PR below.
          log(`  #${issue.number}: PR #${open.number}: a stale account-wait record (the review label went on since) was removed`);
        }
        // The sandbox route's record of this Objective, read once for the two passes below.
        let boxRecord = null;
        if (sandbox) {
          const read = await recordRead(issue.number);
          if (!read) continue;
          boxRecord = read.record;
        }
        // A labelled PR with no review start since its label lost its review launch: the sweep names it again.
        if (sandbox && reviewing && !pr.draft) {
          const labelledAt = await objectiveLabeledAt(repo, open.number, REVIEW_LABEL, opts).catch(() => null);
          const record = boxRecord;
          boxRecords.set(issue.number, record);
          const holds = stageHolds(record, Date.now(), inputs.timeoutMinutes * 60_000);
          if (holds) leaseDue(issue.number, record);
          if (quotaWaiting(record)) due(issue.number, "quota", Date.parse(record.quota.retryAt));
          if (labelledAt && !launchedSince(record, "review", labelledAt) && !holds && !quotaWaiting(record)) {
            const settled = await settleMarkers(issue.number, record, labelledAt);
            if (settled.unread) {
              await blockUnreadLaunch(issue, settled.unread, "review");
              continue;
            }
            boxRecords.set(issue.number, settled.record);
            if (transientHold(settled.record, labelledAt)) vendorHeld.push({ n: issue.number, at: refusalStreakAt(settled.record, labelledAt), flight: settled.flight !== null });
            const next = relaunchAfter(settled, labelledAt, Date.now(), { grace: "review-grace", failed: issue.number === failedLaunch });
            if (next.relaunch) relaunch.push(issue.number);
            else due(issue.number, next.due, next.at);
            relaunchStage[issue.number] = "review";
          }
        }
        // A fix pass in review that waits on CI for its head: the check event lost, the sweep names it once CI is done.
        if (sandbox && !relaunch.includes(issue.number)) {
          const record = boxRecord;
          boxRecords.set(issue.number, record);
          const holds = stageHolds(record, Date.now(), inputs.timeoutMinutes * 60_000);
          if (holds) leaseDue(issue.number, record);
          if (record?.waiting === "checks" && !holds && (await checksFinished(issue.number, record))) {
            relaunch.push(issue.number);
            relaunchStage[issue.number] = record.stage;
          }
        }
        // Only a conflicting PR an Action's job may review needs the live jobs read (once per tick).
        // A failed read counts as "a review may be running" for every PR this tick: a later tick sends it back.
        const jobs = jobMayReview({ issue, pr, reviewing });
        if (jobs && !liveJobs) {
          liveJobs = await activePendulumJobs(repo, readToken, { strict: true }).catch((e) => ({ failed: e }));
          if (liveJobs.failed) retry("live jobs");
        }
        const reviewRunning = jobs && (!!liveJobs.failed || liveJobs.review.has(issue.number));
        if (jobs && liveJobs.failed) log(`#${issue.number}: live jobs unreadable (${String(liveJobs.failed.message).slice(0, 80)}); no send-back this tick`);
        if (!pr) {
          retry(`PR #${open.number}`);
          continue;
        }
        // One decision for the PR (reconcile.mjs): what GitHub shows of it, the rebases so far and whether a queue
        // updates it say whether its branch is updated, it goes back for a rebase, it Blocks or it merges.
        const facts = { ...recon[issue.number].facts, pr: prFact(pr), queue, autoMerge: !!inputs.autoMerge, rebase: { rebases: recent, stuck, reviewRunning, limit: inputs.rebaseLimit } };
        const d = reconcile(facts);
        const decision = d.action === "update branch" ? "update" : d.action === "send back" ? "rebase" : d.action === "block" ? (d.rebase ?? null) : null;
        const sendHeld = sendBackStep({ decision, unread, twoAccounts: twoAccounts(issue) });
        if (sendHeld === "accounts") {
          log(`  #${issue.number}: PR #${open.number} needs a rebase, but ${routeTwoLine(accountPin(issue.labels).two)}`);
          prDone[issue.number] = [{ state: d.state, action: "wait", event: "account-labels" }];
          // Its rebase waits for a person: Pendulum no longer drives it, so no sibling waits for it in the merge order.
          if (!dryRun) await endDrive(repo, issue.number, opts, { memo, log });
          continue;
        }
        if (sendHeld === "retry") {
          retry(`#${issue.number}'s send-backs`);
          continue;
        }
        const n = issue.number;
        if (dryRun) {
          // The merge order as the act would read it (act.mjs ordered), with no note written: a held PR is neither
          // updated nor sent back.
          const head = pr.head?.sha;
          const held =
            ["update branch", "send back"].includes(d.action) && inputs.autoMerge && head
              ? await orderGate(repo, { issue: n, prNumber: pr.number, head, turns: d.action === "update branch" && strict === true, objectiveLabel: inputs.objectiveLabel, kind: d.action === "send back" ? "rebase" : "merge", trials: trialsOfPr, memo, tends: tendedHere, write: false }, opts).catch(() => ({ why: "unread" }))
              : null;
          if (held) orderHeld.push(n);
          else if (d.action === "update branch") updated.push(n);
          else if (d.action === "send back") sentBack.push(n);
          else if (d.action === "block") statuses[n] = "Blocked";
          continue;
        }
        // With auto_merge off no merge pass looks at this PR, and that is where a dropped review is asked for again.
        if (d.action === "nothing" && !inputs.autoMerge && reviewDropped(facts.exits.at(-1), pr)) await under(n, "review label", () => askDroppedReview(repo, { issue: n, pr }, opts));
        prDone[n] = [d];
        if (!["update branch", "send back", "block", "merge"].includes(d.action)) continue;
        // The action, under the Objective's lease (act.mjs): a behind branch updated by GitHub (no worker, no model;
        // GitHub's signed merge commit is the one new head the merge pass accepts without another review), a rebase
        // asked for, a Block, or the merge. The merge: the reviewed, validated head (or GitHub's signed update of it)
        // merges once its required checks are green, with no unread maintainer decision. Nothing is armed between
        // ticks, and what the merge call answers is reconciled again, so a refusal means here what it means to the
        // review stage (#760, #744). A stage that holds the lease (a review that merges as it ends) is waited for.
        if (d.action === "merge" && queue && queueTimeout === undefined) {
          queueTimeout = await queueTimeoutMin(repo, opts);
          hungMs = queueHungMs(queueTimeout);
        }
        const ctx = { prData: pr, notify: inputs.notify, stage: "dispatch", rebase: { recent, already, stuck, record, since }, rebaseLimit: inputs.rebaseLimit, deferNotice: true, merge: { queue, strict, trials: trialsOfPr, memo, tends: tendedHere, checkNames: inputs.ciChecks, hungMs, queueTimeout, actionsToken: backend().name === "local" ? null : inputs.githubToken || null, cache, stall: inputs.stall, objectiveLabel: inputs.objectiveLabel, issueData: issue, issueEvents: timelines[n], thirdParty: inputs.thirdPartyReviewers, reviewPolicy: inputs.reviewPolicy, redLabels: inputs.redLabels, redIssues, editCheck: () => openEditCheck({ inputs }), commentCheck: () => openCommentCheck({ inputs }) } };
        // A merge, an update and a rebase take the lease only when they come to a write (act.mjs leasesItself, reconcile.mjs
        // lazyLease): a PR that waits (its checks, the merge queue, a person, a sibling ahead of it) is read under none,
        // so a waiting PR writes nothing a tick. Every other write is made under the lease from the start.
        const lazy = leasesItself(d.action) ? lazyLease(repo, n, { ...me, action: d.action }, opts) : null;
        const done = lazy ? await act(repo, n, facts, d, { ...ctx, lease: lazy.take }, opts).finally(() => lazy.release()) : await under(n, d.action, () => act(repo, n, facts, d, ctx, opts));
        if (!done) continue;
        prDone[n] = [d, done];
        const how = done.how ?? null;
        if (how === "merged" || how === "queued") merged.push(n);
        // Merged now (not only queued): the default branch moved, and what was read against it is read again.
        if (how === "merged") landed.push(n);
        if (done.updated) updated.push(n);
        if (done.sentBack) sentBack.push(n);
        if (done.sendBack) sendBacks[n] = done.sendBack;
        if (done.notice) notices[n] = done.notice;
        if (done.held || how === "order-wait") {
          orderHeld.push(n);
          const on = (done.held ?? done.report?.order)?.on;
          if (on) heldOn[n] = on;
        }
        if (done.retry) retry(`#${n}'s ${done.retry}`);
        if (done.report?.watch) queueWatch.push(open.number);
        if (done.report?.retry) retry(`#${n}'s hung queue step`);
        if (how === "order-wait") log(`  #${n}: ${done.report?.reason ?? `PR #${open.number} waits in the merge order`}`);
        else if (how === "red-wait") log(`  #${n}: ${done.report?.reason}`);
        // A Question the merge pass asked (act.mjs "ask") is said where it is applied.
        else if (how && !["lease", "not-recorded", "pending", "queue-wait", "in-queue", "not-open", "held", "person-threads", "stopped", "ask"].includes(how)) log(`  #${n}: PR #${open.number} ${how}`);
        if (done.action === "next part") nextParts.push(n);
        if (done.action === "finish") issue.state = "closed";
        statuses[n] = done.state;
      } catch (e) {
        log(`  #${issue.number}: ${String(e?.message || e).slice(0, 160)}; the next tick reads it again`);
        retry(`#${issue.number}`);
      }
    }
  } finally {
    trialsTick?.close();
  }
  // A PR the order held this tick whose holder stopped being driven later in the same tick (its note ended: overlap.mjs
  // orderReleases) is read again at once, by a retry wake, not at the next cron.
  if (orderHeld.length && orderReleases() > releasedBefore) {
    if (!deadlines.some((d) => d.kind === "retry")) due(null, "retry", now.getTime() + RETRY_WAKE_MS);
    log(`the merge order held ${orderHeld.map((n) => `#${n}`).join(", ")} while a PR it waited for stopped being driven; a retry is due`);
  }

  watch.mark("review");
  // max_concurrent caps the repository as a whole (LOCAL.md): the Running count is every route's Objectives (a local
  // loop's paused ones too, which stay Running), never only the ones this route picks from. Drafts are not in `issues`.
  // A narrowed tick that may start one (a Queued Objective it read, or a send-back) reads every Objective of this route first.
  if (narrowed && (sentBack.length || wanted.some((i) => statuses[i.number] === "Queued"))) await widen();
  const running = runningNow();
  // Oldest first: a Queued Objective this tick only widened to (its labels showed every slot taken) is a full pass's
  // to weigh against the named one, so none starts here (#1023).
  if (narrowed && running < inputs.maxConcurrent && readable.some((i) => !issues.includes(i) && statuses[i.number] === "Queued")) {
    wanted = wanted.filter((i) => statuses[i.number] !== "Queued");
    retry("a start a full pass weighs oldest first");
  }

  const spendRead = await spend;
  const { spentToday, unknownToday, billingToday, usageError } = spendRead;
  if (usageError) retry("today's spend");
  watch.mark("spend");

  const held = { ...restarting, ...projectHeld };
  // A local loop's own holds (local.mjs serve, #2667). localHeld: Objectives whose stage runs on its box, never picked
  // while a read still shows them Queued. localStopped: ones whose stage there ended with a Question or a Block, after
  // its exit labels were written. A listing can be older than that write, so a stop that reads Queued is held unless a
  // fresh read of the issue agrees it is Queued (the stop never reached GitHub, or a person cleared it). A stop is
  // released only by that read, a trusted answer above, or the issue leaving the Objectives; any other state keeps it.
  const released = [];
  for (const key of Object.keys(localHeld || {})) held[Number(key)] ??= localHeld[key];
  // localHold(issue): the loop's hold read on the listing's own issue (its labels), never picked while it gives a reason
  // (local.mjs limitHold: the account the Objective runs on has its usage limit spent).
  if (localHold) for (const issue of wanted) {
    const why = localHold(issue);
    if (why) held[issue.number] ??= why;
  }
  // Two account labels on GitHub Actions and the cloud sandbox, with accounts declared there (lib/accounts.mjs, #267): no
  // stage starts until one is left; the Objective waits Queued, never Blocked for it, as in local mode.
  for (const issue of wanted) if (twoAccounts(issue)) held[issue.number] ??= routeTwoLine(accountPin(issue.labels).two);
  for (const [key, reason] of Object.entries(localStopped || {})) {
    const n = Number(key);
    const issue = wanted.find((i) => i.number === n);
    const step = stopStep({ listed: !!issue, cleared: reset.includes(n) || answered.includes(n) || resumedHere.includes(n), state: issue && statuses[n] });
    if (step === "release") released.push(n);
    else if (step === "read") {
      const fresh = await getIssue(repo, n, opts).catch(() => null);
      const state = fresh ? await readFacts(repo, n, opts, { issue: fresh, label: inputs.objectiveLabel, holder: me.holder, maxParts: inputs.maxParts }).then((f) => reconcile(f).state, () => null) : null;
      if (state === "Queued") {
        released.push(n);
        log(`#${n}: its stop here is not on GitHub (a fresh read shows it Queued); it can run again`);
      } else held[n] ??= reason;
    }
  }
  // A Queued Objective whose last start the vendor refused for its quota waits out the backoff its record names
  // (launch.mjs). One named by hand (workflow_dispatch with an issue) does not wait.
  const deferred = {};
  // Read a few at a time, like the relations above.
  if (sandbox && !inputs.issue) {
    await pooled(wanted, RELATION_READS, async (issue) => {
      if (NOT_READY_STATUSES.has(statuses[issue.number])) return;
      const defer = sandboxDeferral(await recordRead(issue.number), now.getTime());
      if (defer) deferred[issue.number] = defer.reason;
      if (defer?.due) due(issue.number, "quota", defer.due);
    });
    watch.mark("quota");
  }

  // Who started each pick (its latest start: the label applied or the draft label taken off, objective-trust.mjs
  // startsOf) must be a person who can push or a pinned maintainer (stop.mjs labelTrust), as for recovery above: one
  // anyone else started is held Queued, never run, with one note. Unread waits a tick. Checked on the picks alone, again
  // until every pick is one a person started; a requeue or restart this tick, or one named by hand, was a person's go.
  const startChecked = new Set([...reset, ...restarted, ...(inputs.issue ? [inputs.issue] : [])]);
  const startRefused = async (n) => {
    timelines[n] ??= await timelineOf(repo, n, reads).catch(() => null);
    const events = timelines[n];
    return drive(startSteps(n, events, { label: inputs.objectiveLabel, issue: wanted.find((issue) => issue.number === n) }), (s) =>
      s.retry ? retry(s.retry) : s.trust ? goTrust(events, n, mayGo)(s.trust.actor ?? null, s.trust) : refuseGo(n, events, s.refuse, "Queued"),
    );
  };
  // An Objective a person stopped in review and resumed goes back to that review, with nothing for a worker to do (#1706;
  // act.mjs reviewBackSteps): never a pick, so no cap holds it. Any other goes on to the picks below. Held as a pick is
  // by who started it, an open blocker and this loop's own holds.
  const reviewResumed = [];
  for (const issue of dryRun ? [] : wanted) {
    const n = issue.number;
    const r = recon[n];
    const was = held[n] || statuses[n] !== "Queued" || !backend().trigger.routes(issue) || issue.relationsUnread || shownState(r.decision, issue) !== "Queued" ? null : stoppedInReview(r.facts, r.decision);
    if (!was) continue;
    if (!startChecked.has(n)) {
      startChecked.add(n);
      const why = await startRefused(n);
      if (why) {
        held[n] = why;
        continue;
      }
    }
    const { number: prNumber } = r.facts.pr;
    const work = await drive(reviewBackSteps({ was, events: timelines[n], label: inputs.objectiveLabel }), reviewBackIO(repo, { issue: n, prNumber, local: hasLocalLabel(issue), ciChecks: inputs.ciChecks }, opts));
    if (work) {
      log(`  #${n}: resumed after a stop in review; a worker takes it: ${work}`);
      continue;
    }
    if (!(await under(n, "resume", () => backToReview(repo, n, prNumber, opts)))) {
      held[n] = "its review could not be started again; next tick";
      continue;
    }
    await reread(issue);
    await draw(n, "In review");
    reviewResumed.push(n);
    log(`  #${n}: resumed after a stop in review; PR #${prNumber} is ready again and its review goes on`);
  }
  // What each Objective waits for in the merge order, for the priority that lends (startRanks): as its own note says, and
  // as this tick itself held it, which is newer.
  const waits = { ...Object.fromEntries(wanted.map((i) => [i.number, orderWaitOn(recon[i.number]?.facts.read?.comments ?? null, i.number)?.issue])), ...heldOn };
  // Each Objective's own open PR (`pendulum/<n>` in this repository, prFinder), from the facts read above. One whose part
  // merged this tick has facts from before the merge; its next part is new work.
  const begun = wanted.map((i) => i.number).filter((n) => recon[n] && !nextParts.includes(n));
  const openPrs = Object.fromEntries(begun.filter((n) => recon[n].facts.pr?.state === "open").map((n) => [n, recon[n].facts.pr.number]));
  // `paused`: those whose newest record is a stage's pause or wait, PR or none.
  const rankBy = { issues: wanted, repo: repo.full, statuses, waits, openPrs, paused: begun.filter((n) => ["paused", "waiting"].includes(recon[n].facts.exits?.at(-1)?.kind)) };
  // Built ahead (#1729, ahead-start.mjs): a Queued Objective of this route whose one open blocker has finished code
  // (its PR ready, its work delivered, as this tick reconciled it) may start on that code. Each one picked has that PR
  // read once more before it starts (its files and its head's checks, aheadStart below): only a pick costs the reads.
  const aheadOn = {};
  for (const issue of dryRun ? [] : wanted) {
    const n = issue.number;
    if (statuses[n] !== "Queued" || !backend().trigger.routes(issue)) continue;
    const on = builtOnCandidate(issue, recon[n]?.facts, repo.full);
    if (on && (on.record || !blockerUnfinished(recon[on.number], { dropped: on.dropped }))) aheadOn[n] = on;
  }
  const pick = () =>
    selectReady({
      ahead: Object.fromEntries(Object.entries(aheadOn).map(([n, on]) => [n, `#${on.number}`])),
      deferred,
      ...rankBy,
      running,
      held,
      maxConcurrent: inputs.issue ? running + 1 : inputs.maxConcurrent,
      dailyUsd: inputs.dailyUsd,
      spentToday,
      unknownToday,
      billingToday,
    });
  let picked = pick();
  // GitHub's REST quota for this token, refused in a read of this tick (answered since or not) or held spent from
  // before it, read once: nothing starts (below), so no start is read.
  const spent = tickHoldUntil(spentFrom, token);
  if (!spent) for (let unchecked = picked.ready.filter((n) => !startChecked.has(n)); unchecked.length; unchecked = picked.ready.filter((n) => !startChecked.has(n))) {
    let refused = false;
    for (const n of unchecked) {
      startChecked.add(n);
      const why = await startRefused(n);
      if (why) [held[n], refused] = [why, true];
      const on = why ? null : aheadOn[n];
      if (!on || on.record) continue;
      const start = await aheadStart(repo, { on: on.number, r: recon[on.number], dropped: on.dropped, ciChecks: inputs.ciChecks, protectedList: protectedPaths(inputs.protectedAdditions) }, opts).catch((e) => ({ why: `#${on.number}'s PR could not be read (${String(e?.message || e).slice(0, 120)})` }));
      if (start.record) [on.record, on.fresh] = [start.record, true];
      else {
        log(`  #${n}: not started ahead of its blocker: ${start.why}`);
        delete aheadOn[n];
        refused = true;
      }
    }
    if (refused) picked = pick();
  }
  // Queued work daily_usd held back starts when the UTC day turns (a spend that could not be read is a retry, above).
  const capWake = dailyCapWake(picked.skipped, { usageError, now: now.getTime() });
  if (capWake) due(null, "daily-cap", capWake);
  // The Objectives daily_usd holds, each noted on its issue while it holds it, and the notes of those it no longer holds
  // deleted (cap-hold.mjs), so `pendulum wait` tells the hold from GitHub on any machine. Only the Objectives this tick
  // weighed against the cap are touched, and of those not the ones whose weighing bailed on an unread fact or a backoff
  // (selectReady's UNDECIDED skips, the lost stages whose relaunch it could not decide); one owed a note has its comments
  // read afresh first. Open Objectives it did not weigh keep theirs (another route's, a narrowed tick's). The repository's
  // recent comments, read again as the day's spend read them (conditional, so unchanged pages cost no rate limit), give
  // the notes left on Objectives no tick weighs any more (stopped, closed, unlabelled): deleted, unless written since the
  // listing (`listedAt`), which may be on one filed after it. An unread spend writes nothing.
  if (!usageError && !dryRun) {
    const capHeld = [...picked.skipped.filter((s) => s.code === DAILY_CAP).map((s) => s.number), ...relaunchCapHeld];
    const undecided = [...picked.skipped.filter((s) => s.code === UNDECIDED).map((s) => s.number), ...[...lostUnsure].filter((n) => !relaunched.includes(n) && !relaunchCapHeld.includes(n))];
    const weighed = new Set(wanted.map((i) => i.number));
    const keep = open.map((i) => i.number).filter((n) => !weighed.has(n));
    const read = Object.entries(recon).map(([n, r]) => ({ n: Number(n), comments: r.facts.read?.comments ?? null })).filter((x) => Array.isArray(x.comments));
    const steps = holdSteps({ read, evaluated: [...weighed], undecided, held: capHeld, keep, sweep: true, listedAt, spend: { spent: spentToday, unknown: unknownToday, byBilling: billingToday }, limit: inputs.dailyUsd, now: now.getTime() });
    await drive(steps, (step) => {
      if (step.read === "comments") return listComments(repo, step.issue, { ...opts, fresh: true });
      // The very read the day's spend made (todaysSpend: its URL, token and cache), so its pages answer 304s.
      if (step.read === "recent") return rest(`repos/${repo.full}/issues/comments?since=${step.since}&per_page=100`, { token: reads.token, cache: reads.cache, paginate: true });
      const write = step.write === "post" ? rest(`repos/${repo.full}/issues/${step.issue}/comments`, { ...opts, method: "POST", body: { body: step.body } }) : rest(`repos/${repo.full}/issues/comments/${step.id}`, { ...opts, method: "DELETE" });
      return write.then(
        () => log(`  #${step.issue}: ${step.write === "post" ? "daily_usd holds it; noted on the issue" : "a daily_usd hold note of its deleted (no longer held, or one too many)"}`),
        (e) => log(`  #${step.issue}: its daily_usd hold note could not be ${step.write === "post" ? "posted" : "deleted"} (${String(e?.message || e).slice(0, 120)})`),
      );
    });
  }
  // Siblings on the same files (#277, #340, lib/overlap.mjs): every pick starts, since each has work of its own to
  // write; one whose known files overlap an active sibling's gets a note saying so (announceStarts, below). What
  // waits is a conflicting PR's merge and its rebase, in the merge order (overlap.mjs orderSteps, the pass above).
  const order = !inputs.issue && picked.ready.length ? await orderSiblings(repo, { issues: factsRead, statuses, ready: picked.ready, prs: prsSeen, autoMerge: !!inputs.autoMerge, landed }, opts, { log }) : null;
  const ranks = startRanks(rankBy);
  // The PRs sent back to rebase take their place among the picks before the room is counted.
  if (!inputs.issue) picked.ready = startOrder({ sentBack, ready: picked.ready, ranks }).map((s) => s.issue);
  if (sentBack.length && !inputs.issue) roomHold(picked, Math.max(0, inputs.maxConcurrent - running), "max_concurrent reached");
  // The sandbox vendor refusing starts (its retry pending): the queue is not drained into an outage. The retries
  // themselves still go. Whether it refuses everyone is read from the other Objectives' sandbox records since each
  // refusal streak began (logic.mjs vendorEvidence): one that started since says the vendor serves others, and that
  // refusal holds nothing. Otherwise at most one start goes into the suspected outage at a time: while one is in flight
  // (another Objective's launch since, a held one's own retry in flight or named this tick), every new pick waits for its
  // answer; with none in flight (another was refused too, or none tried), one new pick goes as the next try, and the
  // rest wait. So two Objectives each refused for reasons of their own never hold the route for good: each try that
  // starts frees it.
  const evidence = (h) => vendorEvidence(h.at, [...boxRecords].filter(([n]) => n !== h.n).map(([, r]) => r));
  const vendorDown = vendorHeld.filter((h) => evidence(h) !== "up");
  if (sandbox && vendorDown.length && !inputs.issue && picked.ready.length) {
    const trying = vendorDown.some((h) => h.flight || relaunch.includes(h.n) || evidence(h) === "trying");
    const held = trying ? picked.ready : picked.ready.slice(1);
    const why = `the ${inputs.sandbox} sandbox is refusing starts (#${vendorDown.map((h) => h.n).join(", #")} waits to retry); ${trying ? "a start into it is in flight, and new Objectives wait for its answer" : `#${picked.ready[0]} starts as the one try into it, and the other new ones wait`}`;
    if (held.length) {
      picked.skipped = [...picked.skipped, ...held.map((n) => ({ number: n, reason: why }))];
      picked.ready = picked.ready.filter((n) => !held.includes(n));
      picked.reason = why;
    } else log(why);
  }
  // GitHub's REST quota for this token spent (a read above met it and went on without its answer): nothing new starts
  // until its reset, since the new stages' first reads would meet it too. Said once. Its GraphQL quota alone holds nothing.
  const quotaWhy = quotaHold(picked, spent);
  if (quotaWhy) log(quotaWhy);
  // A local loop's own capacity (local.mjs serve): it starts no more than its machine has room for, so none is labelled
  // Running idle. localTake(stages): the loop reads that room, takes slots of its machine's budget now, before
  // any pick is labelled, for the picks and its own waiting reviews in one order (logic.mjs stageOrder), and answers how
  // many of the picks got one (`got`) and what holds the rest (`why`: the machine's budget or load, the loop's own cap, or
  // a switch to a new pinned release). `noRoom`: the picks it had none for, which its next tick weighs against its reviews.
  let noRoom = [];
  if (localTake && picked.ready.length) {
    const stages = startOrder({ sentBack: picked.ready.filter((n) => sentBack.includes(n)), ready: picked.ready, ranks });
    const { got, why } = localTake(stages);
    noRoom = stages.slice(got);
    roomHold(picked, got, why);
  }
  // The launch locks (lib/lock.mjs) a launcher left behind (a job cut off mid-call) or someone else made: released here,
  // compare-and-swap on what was read, so a live holder's lock is never dropped.
  if (sandbox && !dryRun) {
    const found = await listLocks(repo, opts).catch(() => []);
    if (found.length) {
      const base = await lockBase(repo, opts).catch(() => null);
      for (const r of base ? await sweepLocks(repo, { ...opts, base, locks: found }).catch(() => []) : []) if (r.action !== "kept") log(`  lock ${r.ref.replace(/^refs\//, "")}: ${r.action} (${r.reason})`);
    }
  }

  watch.mark("locks");
  // The notes of the Objectives that start (overlap.mjs): only the final picks, once every later hold has had its say.
  if (!dryRun && !inputs.issue) await announceStarts(repo, { started: picked.ready.filter((n) => !sentBack.includes(n)), issues, order }, opts, { log });
  // Mark the picked issues Running now, so the next cron tick does not pick them again
  // before their matrix jobs start; the worker's doctor step re-marks on failure.
  // A local loop told to stop (localStopping) marks no more: its picks from there on stay Queued, and it returns only
  // the ones it marked. It is told each one before its write (localMarked), so a dispatch that throws midway still
  // leaves it the list to put back to Queued (local.mjs serve).
  // Picks labelled pendulum:local here (adopt) whose mark of that label could not be written yet (lib/local.mjs adoptLocal).
  const unmarked = [];
  if (!dryRun) {
    const unlabelled = new Set();
    // The picks start a few at a time (#911), each its own reads and writes; as many as the relation reads, for the same
    // cause (GitHub's secondary rate limit on concurrent requests). A loop told to stop starts no more.
    await pooled(picked.ready, RELATION_READS, async (n) => {
      if (localStopping?.()) {
        unlabelled.add(n);
        return;
      }
      // A pick without pendulum:local where no Action runs gets the label first: one that cannot be labelled is not started.
      const issue = issues.find((x) => x.number === n);
      if (issue && adoptable(issue)) {
        // Read again just before: one that left Queued or the Objectives meanwhile (the Action, turned on mid-tick, took
        // it) is not started; one a person labelled pendulum:local meanwhile is this loop's without a label of its own.
        const fresh = await getIssue(repo, n, opts).catch(() => null);
        const still = fresh && !stopCause(fresh, inputs.objectiveLabel) ? await readFacts(repo, n, opts, { issue: fresh, label: inputs.objectiveLabel, holder: me.holder, maxParts: inputs.maxParts }).then((f) => reconcile(f).state === "Queued", () => false) : false;
        if (!still) {
          log(`#${n}: ${fresh ? "no longer a Queued Objective" : "could not be read again"} just before it was labelled ${LOCAL_LABEL}; not started this tick`);
          unlabelled.add(n);
          return;
        }
        if (!hasLocalLabel(fresh)) {
          // Pendulum's mark names the exact label event, so the scorer counts it as Pendulum's (adoptLocal).
          const adopted = await adoptLocal(repo, n, opts).catch((e) => log(`#${n}: ${LOCAL_LABEL} could not be added (${String(e?.message || e).slice(0, 120)}); not started, next tick`));
          if (!adopted) {
            unlabelled.add(n);
            return;
          }
          if (!adopted.marked) unmarked.push(n);
          log(`#${n}: no Action runs Objectives here, so this loop takes it and labels it ${LOCAL_LABEL}${adopted.marked ? "" : `; Pendulum's mark of that label is not written yet (${adopted.why}), so a later tick of the loop that holds it writes it`}`);
        }
      }
      // A send-back's notice goes on its PR only now that its stage starts. Before the lease: the worker reads it to know
      // that its stage is a rebase, so no lease of a lost start is ever relaunched without it. One that cannot be posted
      // starts nothing, and the next tick sends the PR back again.
      if (notices[n]) {
        try {
          await prComment(repo, notices[n].pr, notices[n].body, opts);
        } catch (e) {
          log(`#${n}: its send-back's notice could not be posted (${String(e?.message || e).slice(0, 120)}); not started this tick`);
          retry(`#${n}'s send back`);
          unlabelled.add(n);
          return;
        }
      }
      // Built ahead: what it is built on is on the issue before its stage starts, which reads its base from there.
      // One whose blocker's PR was not read again this tick is not started.
      if (aheadOn[n] && !aheadOn[n].record) {
        unlabelled.add(n);
        return;
      }
      let wroteAhead = null;
      if (aheadOn[n]?.fresh) {
        const { record } = aheadOn[n];
        try {
          wroteAhead = await writeAhead(repo, n, record, opts);
          log(`  #${n}: starts ahead of ${builtOnName(record)}, on its PR #${record.pr} at ${record.head.slice(0, 7)}`);
        } catch (e) {
          log(`#${n}: what it is built on could not be recorded (${String(e?.message || e).slice(0, 120)}); not started this tick`);
          retry(`#${n}'s start ahead`);
          unlabelled.add(n);
          return;
        }
      }
      // Named before the write: a write whose answer is lost may still have landed.
      localMarked?.(n);
      // The pick takes the Objective's lease for its start (reconcile.mjs takeLease): the stage this run starts (its
      // work job, this loop's stage) begins under it, and a pass that reads it meanwhile waits. On the sandbox route
      // the launch job and its stage are this run's too (reconcile.mjs holderOf). One another pass holds is not started.
      const took = await takeLease(repo, n, { ...me, action: "start work" }, opts).catch((e) => ({ ok: false, error: e }));
      if (!took.ok) {
        log(`#${n}: ${took.other ? `${took.other.holder} holds it for ${took.other.action}` : `its lease could not be taken (${String(took.error?.message || "unread").slice(0, 120)})`}; not started this tick`);
        // The record this pass wrote names a head no stage of its own is built on: another pass's start writes its own.
        if (wroteAhead?.id) await rest(`repos/${repo.full}/issues/comments/${wroteAhead.id}`, { ...opts, method: "DELETE" }).catch((e) => log(`#${n}: the record of a start that did not happen could not be removed (${String(e?.message || e).slice(0, 120)})`));
        unlabelled.add(n);
        return;
      }
      await draw(n, "Running");
    });
    if (unlabelled.size) picked.ready = picked.ready.filter((n) => !unlabelled.has(n));
  }
  // A starting marker for each stage this run names on the sandbox route, written under the record lock: a launch that
  // never runs its course (its job never starts, fails before it writes, or is cut off) leaves it with no outcome, and
  // once GitHub lists its launch job as ended it is stored as a failed start (settleMarkers), so the next try waits its
  // pause and three Block, whatever happened to the job.
  const named = [...picked.ready.map((n) => [n, "work"]), ...relaunch.filter((n) => !picked.ready.includes(n)).map((n) => [n, relaunchStage[n] || "work"])];
  if (sandbox && !dryRun && named.length) {
    // The lock's base, read once.
    const base = await lockBase(repo, opts).catch(() => null);
    for (const [n, stage] of named) {
      const markedAt = new Date().toISOString();
      const w = base ? await writeSandboxRecord(repo, n, opts, (cur) => startingRecord(cur, { vendor: inputs.sandbox, stage, at: markedAt, run: process.env.GITHUB_RUN_ID || "" }), { base }).catch(() => null) : null;
      if (!w?.ok) log(`  #${n}: no starting marker (${w?.refused ? "a launcher's live claim holds the record" : "not written"}); the wake below and the launch grace catch a lost launch`);
      // This run owns the launch it named: a launcher that exits without a tick is looked at again, by a wake of this
      // run's, not the cron, at the earliest its job could have ended (its own limit from now); then its job's state says.
      due(n, "start-retry", Date.parse(markedAt) + LAUNCH_JOB_MS + 1000);
    }
  }
  watch.mark("mark");
  // The Waiting draws held back above (#1356), at most WAITING_DRAWS a tick; a later tick draws the rest. One picked or
  // moved on since (no longer Queued) was drawn by that pass.
  const waitingNext = waitingDraws.filter(({ issue }) => statuses[issue.number] === "Queued" && !picked.ready.includes(issue.number));
  for (const { issue, r, state } of waitingOrder(waitingNext).slice(0, WAITING_DRAWS)) {
    // Said as it turns Waiting (#1449): a Blocked one a person resumed would otherwise leave Blocked with no line.
    if (state === "Waiting" && !r.facts.labels.includes(PROJECTION.Waiting.label)) {
      const open = openBlockersOf(issue, repo.full);
      log(`  #${issue.number}: Waiting on ${[open.names.join(", "), ...waitsBeside(open)].filter(Boolean).join(" and ")}; it starts by itself once each has closed, or on its last open Blocked-by dependency's finished pull request`);
    }
    await redraw(issue, r, state);
  }
  if (waitingNext.length > WAITING_DRAWS) log(`${waitingNext.length - WAITING_DRAWS} Waiting label change(s) left for a later tick (at most ${WAITING_DRAWS} a tick)`);
  // Labels taken off this tick: the after-labels nothing carries are deleted once the tidies below are done.
  let afterRemoved = !dryRun && (await tendWaitingNotes(repo, { wanted, recon, statuses, started: picked.ready, objectiveLabel: inputs.objectiveLabel, tends: backend().trigger.tends, kept: keptReadsOf }, opts));
  // The Done and stopped tidies come after the picks are marked Running (#911): a finish card waits for no start. A
  // tidy that throws is retried on a wake and the tick still returns its picks: thrown, the picks marked Running would
  // start nothing (the Action writes its matrix only from what dispatch returns).
  // Done: an issue closed by any route (the merged PR's "Closes #N", or a human) loses its
  // state label and its card moves to Done. No job runs on merge, so the cron does it. A local loop does it only for
  // the Objectives it routes, and records its removals as Pendulum's first (#2668).
  const done = [];
  // The merged Objectives whose finish card this tick posted.
  const finished = [];
  // The closed Objectives whose tidy this tick did their first work on (their finish, or their state labels taken
  // off), never a card-only re-tidy, which repeats on a board that never shows Done (#1526).
  const closed = [];
  // The comments of each closed Objective the Done pass read this tick, by number: the late threads' pass reads them again from here.
  const closedComments = new Map();
  let recent = [];
  if (!dryRun) {
    try {
      recent = closedHere((await recentlyClosedByLabel(repo, inputs.objectiveLabel, DONE_WINDOW_HOURS, opts).catch(() => [])).filter(tends), scope, { sweep, now: new Date(now).getTime() });
      // Every closed one's card in one read, not one read each.
      const cards = project && recent.length ? await projectStatuses(project, repo, recent.map((c) => c.number), opts) : {};
      // Whether each one's finish is due is read from its exit records (reconcile.mjs: a closed issue with records whose
      // newest is not `finished`), one conditional read each; one that cannot be read waits for the next tick.
      // One whose `finished` record this process has read or written (finishedSeen, by this close) is read no more.
      const ran = {};
      // A few at a time (RELATION_READS): a busy repository closes some two hundred in the window (#1794).
      await pooled(recent.filter(tends), RELATION_READS, async (c) => {
        if (finishedSeen.has(closeKey(repo, c))) {
          ran[c.number] = { ran: true, finished: true };
          return;
        }
        const exits = await listComments(repo, c.number, cached).then(
          (list) => {
            closedComments.set(c.number, list);
            return exitsOf(list, c.number);
          },
          () => null,
        );
        if (!exits || exits.unread) retry(`#${c.number}'s records`);
        else {
          ran[c.number] = { ran: exits.records.length > 0, finished: exits.records.at(-1)?.kind === "finished" };
          if (ran[c.number].finished) finishedSeen.add(closeKey(repo, c));
        }
      });
      for (const { number, labels, due } of doneTidies(recent, { cards, project: !!project, tends, ran })) {
        // Under a person's login (a local loop) the PR body keeps no finish block: the card on the issue is the record.
        const issue = recent.find((i) => i.number === number) ?? null;
        const usageToken = inputs.githubToken || token;
        const step = async (s) => {
          switch (s.read ?? s.write) {
            case "open-pr":
              return findPr(repo, `pendulum/${number}`, opts);
            case "stop-pr":
              return applyStop(repo, number, { pr: s.pr, closed: true, project }, opts);
            case "book":
              return bookClosingMerge(repo, number, opts);
            case "card":
              return postFinishCard(repo, issue, opts, { label: inputs.objectiveLabel, prBody: !backend().trigger.asPerson, appId: inputs.appId || process.env.PENDULUM_LOCAL_APP_ID || null, log, notify: inputs.notify, records: (n, want) => objectiveRecords(repo, n, { token: usageToken, want, download: (a) => downloadArtifactResult(repo, a, usageToken) }) });
            case "done-record":
              return upsertComment(repo, number, marker(number, "done"), doneRecord(labels), opts);
            case "open-lines": {
              const comments = closedComments.get(number) ?? (await listComments(repo, number, opts));
              return closedParentLines({
                issue,
                comments,
                own: ownComment,
                here: repo.full,
                read: {
                  children: (n) => rest(`repos/${repo.full}/issues/${n}/sub_issues?per_page=100`, { ...opts, paginate: true }).then((r) => r || []),
                  comments: (n) => listComments(repo, n, opts),
                  // Its newest pull request; when that merged, the merges its records name as followed and its reopenings.
                  closing: async () => {
                    const [pr = null] = ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${number}`)}&sort=created&direction=desc&per_page=20`, opts));
                    const exits = exitsOf(comments, number).records;
                    const whole = wholeStands(exits);
                    if (whole || !pr?.merged_at) return { pr, whole };
                    const events = await rest(`repos/${repo.full}/issues/${number}/events?per_page=100`, { ...opts, paginate: true });
                    return { pr, followed: followedOf(exits), reopened: (events || []).filter((e) => e.event === "reopened").map((e) => e.created_at) };
                  },
                },
              }).then((open) => (open ? upsertComment(repo, number, closedMark(number), closedNote(open, { closed: issue.closed_at, plain: sanitize }), opts) : null));
            }
            case "label":
              return project_(repo, number, "Done", opts, { board: project, note: log });
            case "card-move":
              // Drawn with the label (reconcile.mjs project).
              return null;
            case "stop":
              return applyStop(repo, number, { closed: true, project }, opts);
            default:
              throw new Error(`no such step: ${JSON.stringify(s)}`);
          }
        };
        const r = await drive(doneSteps({ number, labels, due, closed: issue, local: backend().name === "local", asPerson: backend().trigger.asPerson, now }), step);
        if (r.finished) finished.push(number);
        // A closed issue's PRs: a line on Pendulum's updates of one still open says it merged (the merge queue's, with no pass of
        // Pendulum's on it) or was closed unmerged (updates.mjs).
        if (due) await endUpdates(repo, number, { comments: closedComments.get(number) ?? null }, opts, { log });
        // Tidied once: the record says so (reconcile.mjs: a closed issue whose last record is `finished` needs nothing).
        if (r.owed) retry(`#${number}'s state label`);
        if (due && (r.finished || r.done) && !r.owed) await writeExit(repo, number, { kind: "finished", stage: "dispatch", reason: r.finished ? "finished" : "tidied with no finish card" }, opts).then(() => issue && finishedSeen.add(closeKey(repo, issue))).catch((e) => log(`  #${number}: finished record: ${String(e?.message || e).slice(0, 120)}`));
        if (r.done) done.push(number);
        if (r.done && (due || labels.length)) closed.push(number);
      }
      // A closed Objective waits on nothing (#1550): its after-labels come off and its comment ends.
      for (const c of recent) if (tends(c)) afterRemoved = (await endWaitingNote(repo, c, closedComments.get(c.number) ?? null, opts)) || afterRemoved;
    } catch (e) {
      retry(`the Done tidies (${String(e?.message || e).slice(0, 120)})`);
    }
  }
  // Late threads (#885, #995): a review thread that lands on a merged Objective PR after its finish card was written is
  // named on that card by the next tick that sees the PR changed and reads that Objective (the scheduled tick, or one
  // whose Done pass reads it: closedHere, #1023, #1038), never only by the run its own review event started (GitHub drops a pending run its
  // concurrency group replaces). Of the Objectives closed in the Done window that this
  // route writes cards for, one read of the closed PRs changed since the oldest close finds the cards that could be
  // stale (lateThreadPrs); only theirs have their threads read.
  const localRoute = backend().name === "local";
  const cardsHere = recent.filter((c) => backend().trigger.tends(c) && hasLocalLabel(c) === localRoute);
  if (cardsHere.length) {
    try {
      const since = cardsHere.map((c) => c.closed_at).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
      const changed = await closedPrsUpdatedSince(repo, since, opts);
      const appId = inputs.appId || process.env.PENDULUM_LOCAL_APP_ID || null;
      // One whose pull requests changed no further since this process found nothing late on its card is not read again (#1796).
      const moved = changesByBranch(changed);
      const movedAt = (c) => moved.get(`pendulum/${c.number}`);
      const late = cardsHere.filter((c) => movedAt(c) && lateChecked.get(closeKey(repo, c)) !== movedAt(c));
      await pooled(late.filter((c) => !closedComments.has(c.number)), RELATION_READS, (c) =>
        listComments(repo, c.number, cached).then(
          (list) => closedComments.set(c.number, list),
          () => retry(`#${c.number}'s comments`),
        ),
      );
      for (const c of late) {
        const comments = closedComments.get(c.number);
        if (!comments) continue;
        const prs = lateThreadPrs(ownCard(comments, c.number, pendulumOwn(appId))?.body, c.number, repo.full, changed);
        // Only a merged card's answer stands: these comments may be from before the Done pass wrote it, over a Question's or a Block's.
        if (!prs?.length) {
          if (prs) lateChecked.set(closeKey(repo, c), movedAt(c));
          continue;
        }
        const said = await lateThreadCard(repo, c.number, prs, opts, { appId });
        if (said !== "same" && said !== "checked") log(`  #${c.number}: merged PR ${prs.map((p) => `#${p}`).join(", ")} changed; its finish card's unanswered threads: ${said}`);
      }
    } catch (e) {
      retry(`the late review threads (${e?.status ? `HTTP ${e.status}: ` : ""}${String(e?.message || e).slice(0, 120)})`);
    }
  }

  // Closed cards: every card on the board whose issue is closed ends in Done, whatever labels it carries now and
  // whoever closed it. An issue whose Objective label a person took off and then closed is no Objective, so no pass
  // above reads it again and its card stayed where the stop put it. A closed Objective still in the Done window is the
  // Done pass's (logic.mjs closedCardTidies). One a write fails on stays on the list for the next sweep tick.
  const carded = [];
  if (!dryRun && project && board.closed?.length) {
    for (const { number, itemId, labels } of closedCardTidies(board.closed, { repo: repo.full, objectiveLabel: inputs.objectiveLabel, now: new Date(now).getTime() })) {
      try {
        for (const l of labels) await removeLabel(repo, number, l, opts);
        await setCardStatus(project, itemId, "Done", opts);
        carded.push(number);
      } catch (e) {
        log(`  #${number}: its closed issue's card: ${String(e?.message || e).slice(0, 120)}; the next sweep tick tries again`);
      }
    }
    if (carded.length) log(`closed, their cards moved to Done: ${carded.map((n) => `#${n}`).join(", ")}`);
  }

  watch.mark("done");
  // Stopped: an open issue still marked Running or In review whose Objective label a person removed, or that a person made
  // a draft (`pendulum:draft`, stop.mjs). Its PR goes back to a draft without the review label (no review starts, the
  // merge queue drops it), its state label comes off and its card goes back to Queued, so re-applying the label (or
  // starting the draft) starts it again. A running stage stops itself (its watch on the issue) and tidies the same way; a
  // Running one is tidied here only STOP_GRACE_MS after its stop (the label's removal, the draft label's application),
  // for a stage that died or never saw the stop. A local loop tidies only the Objectives it routes.
  // The one read of Pendulum's own state labels a pass decides on (#803): an issue a person stopped is no Objective any
  // more, so no pass reconciles it, and the state label left on it is how the projection finds what it must clear.
  // This is the projection cleaning up after itself; the stop is the person's label event, and nothing else is decided
  // from a state label.
  const stopped = [];
  // The issues listed by a state label, whatever else they carry: the last pass below looks through them too.
  const byState = [];
  if (!dryRun) {
    try {
      const seen = new Set();
      for (const label of ["pendulum:in-review", "pendulum:running"]) {
        const list = await listIssuesByLabel(repo, label, opts).catch((e) => {
          retry(`the ${label} issues (${String(e.message).slice(0, 80)})`);
          return [];
        });
        byState.push(...list);
        for (const issue of list) {
          const cause = stopCause(issue, inputs.objectiveLabel);
          if (seen.has(issue.number) || (cause !== "unlabeled" && cause !== "draft") || !tends(issue)) continue;
          seen.add(issue.number);
          // A Running one's stop time is read only for it.
          const off = label === "pendulum:running" ? await (cause === "draft" ? labeledBy(repo, issue.number, DRAFT_LABEL, opts).then((e) => e?.at ?? null) : labelRemovedAt(repo, issue.number, inputs.objectiveLabel, opts)).catch(() => undefined) : null;
          const when = stopDue(label, off, Date.now());
          if (when === "retry") retry(`#${issue.number}'s stop time`);
          if (when !== "tidy") continue;
          await applyStop(repo, issue.number, { project }, opts);
          stopped.push(issue.number);
        }
      }
      if (stopped.length) log(`stopped (the label removed, or made a draft), left a draft PR and Queued: ${stopped.map((n) => `#${n}`).join(", ")}`);
      // A stopped Waiting one (#1356) has no stage or PR to stop: its label comes off and its card goes to Queued. A
      // Draft's is in the listing read above; a sweep tick also lists the label, for one a person took the Objective
      // label off.
      const waitingLabel = PROJECTION.Waiting.label;
      const waiting = sweep
        ? await listIssuesByLabel(repo, waitingLabel, opts).catch((e) => {
            retry(`the ${waitingLabel} issues (${String(e.message).slice(0, 80)})`);
            return [];
          })
        : listed.filter((i) => labelNames(i).includes(waitingLabel));
      const unwaited = [];
      for (const issue of waitingStops(waiting, inputs.objectiveLabel, tends)) {
        await project_(repo, issue.number, "Queued", opts, { labels: labelNames(issue), board: project, note: log });
        unwaited.push(issue.number);
        // Its after-labels and its comment too (#1550); the listing's copy shows what is left, for the deletes below.
        afterRemoved = (await endWaitingNote(repo, issue, null, opts)) || afterRemoved;
        const mine = listed.find((i) => i.number === issue.number);
        if (mine) mine.labels = issue.labels;
      }
      if (unwaited.length) log(`stopped while waiting on a dependency, ${waitingLabel} taken off: ${unwaited.map((n) => `#${n}`).join(", ")}`);
    } catch (e) {
      retry(`the stopped tidies (${String(e?.message || e).slice(0, 120)})`);
    }
  }

  // A stage that died left `pendulum:active` on (active.mjs): off where no stage's lease is live. Found in the listings
  // this tick made, so a tick with none left on makes no call for it. An issue no pass above read has its lease read
  // now, on a sweep only: another tick reads nothing its event does not name.
  if (!dryRun) {
    const left = new Set([...listed, ...byState, ...recent].filter((i) => showsActive(i) && tends(i) && (recon[i.number] || sweep)).map((i) => i.number));
    for (const n of left) await tidyActive(repo, n, recon[n]?.facts.lease, opts);
    // Each Objective's status label, on its issue and its open PR, against the ones the tick's listings show on them:
    // written when it differs. Not one whose stage starts now: that stage writes its own. A started one's reasons to
    // wait (issue-meta.mjs waitingLabels) come off with it, since a person who takes Draft off by hand leaves them on.
    const starting = new Set([...picked.ready, ...relaunch]);
    const shows = [];
    for (const issue of issues.filter(tends)) {
      const n = issue.number;
      const r = starting.has(n) ? null : recon[n];
      const pr = r?.facts.pr?.state === "open" ? r.facts.pr : null;
      shows.push({ issue: n, labels: labelNames(issue), pr, want: r ? prStatus(r.facts, ...(prDone[n] ?? [r.decision])) : null, ran: stageRuns(r?.facts.lease), off: waitingLabels(issue.labels) });
    }
    // A stopped Objective is read by no pass: its PR is a draft by then (stop.mjs applyStop), in the same listing.
    const prs = listed.length || stopped.length ? await openPrOf.all().catch(() => null) : [];
    for (const { issue, pr } of prs ?? []) if (pr.draft && !open.some((i) => i.number === issue)) shows.push({ issue, pr: prFact(pr), want: draftStatus(pr) });
    if (prs) for (const i of listed) if (drafts.includes(i.number) && tends(i)) shows.push({ issue: i.number, labels: labelNames(i), want: draftStatus(prs.find((p) => p.issue === i.number)?.pr) });
    // None on a closed one, or on one whose Objective label a person took off: found as it was stopped, by this tick's
    // event, or, for one a loop's last tick read, by one read of it once no listing has it.
    const gone = [...recent, ...byState.filter((i) => stopped.includes(i.number))];
    if (event?.name === "issues" && event.payload?.action === "unlabeled" && event.payload.label?.name === inputs.objectiveLabel) gone.push(event.payload.issue);
    const known = new Set(gone.map((i) => i.number));
    await pooled([...keptReadsOf.keys()].filter((k) => !listed.some((i) => i.number === k)), RELATION_READS, async (n) => {
      const issue = known.has(n) ? null : await getIssue(repo, n, opts).catch(() => undefined);
      if (issue === undefined) return;
      keptReadsOf.delete(n);
      if (issue) gone.push(issue);
    });
    for (const i of gone) if (!listed.some((x) => x.number === i.number) && tends(i)) shows.push({ issue: i.number, labels: labelNames(i), want: "" });
    // At most WAITING_DRAWS a tick, a few at a time: a plan released at once is dozens of them.
    await pooled(shows.filter(statusOwed).slice(0, WAITING_DRAWS), RELATION_READS, (x) => showStatus(repo, x, opts));
  }

  if (!dryRun && (afterRemoved || afterDeletePending)) await deleteUnusedAfter(repo, listed, opts);
  watch.mark("stopped");
  // The Queued Objectives this route leaves to the other one: a local loop says how many once (#455).
  const unrouted = inputs.issue ? [] : issues.filter((i) => !wanted.includes(i) && statuses[i.number] === "Queued").map((i) => i.number);
  // A quota that refused this tick with a rate limit (lib/github.mjs records each with the time GitHub gave): every read
  // again waits for the earliest (rateLimitDeadlines), not for the cron.
  const limit = tickLimit(spentFrom, [token, jobToken]);
  // The earliest moment one of this tick's decisions waits for (reconcile.mjs `until`): a lease's expiry, a pause's end.
  const until = Math.min(...Object.values(recon).map((r) => r.decision.until ?? Infinity));
  return { ...picked, until, unrouted, unmarked, skipped: [...draftSkips, ...picked.skipped], held: heldStarts(picked.skipped, { issues: wanted, statuses }), deadlines: rateLimitDeadlines(deadlines, limit?.at ?? null, Date.now(), { untimed: limit?.asked === false }), relaunch: relaunch.filter((n) => !picked.ready.includes(n)), relaunched, relaunchesUsed, updated, nextParts, merged, running, ...spendFields(spendRead), relationSource, project: project?.title ?? null, reset, answered, released, done, carded, finished, stopped, restarted, vanished, paused, sentBack, sendBacks, noRoom, ranks, orderHeld, thirdPartyResumed, accountResumed, checksResumed, reviewResumed, landed, closed, queue, queueWatch, narrowed, ms: watch.ms };
}

/**
 * The record with the dispatcher's starting marker for `stage` appended (`ok: null`, no code): the launch it names
 * settles it (its claim or its failure drops it, launch.mjs settledLaunches; its skip drops it too, launch.mjs
 * withoutOwnMarker). With no record yet, one that says only this; the record's own time is left as it was, so a later
 * write shows the marker was followed. Null (no marker) over a live claim: a launcher already holds the record, so
 * the launch this run names will skip, and a marker nothing settles would count as a `lost` start.
 */
export function startingRecord(cur, { vendor, stage, at, run }) {
  if (cur?.state === "running" && cur.claim && Date.parse(cur.leaseUntil) > Date.parse(at)) return null;
  const entry = { stage, event: "dispatch", ok: null, run, at };
  const rec = cur ? { ...cur } : { vendor, stage, state: "named", at, launches: [] };
  return { ...rec, launches: [...(rec.launches || []), entry].slice(-KEEP_LAUNCHES) };
}

/** How often the queue watch reads the queue, and the longest it watches (under its job's timeout). */
export const WATCH_POLL_MS = 30_000;
export const WATCH_MAX_MS = 12 * 60_000;

/** The dispatcher's `queue_watch` output: its PR numbers once each, as JSON; "" for none. */
export const watchOutput = (list) => (list?.length ? JSON.stringify([...new Set(list)]) : "");

/**
 * What the queue watch does with one PR's entry as read (session.mjs queueEntryState, `{unread: true}` for a failed
 * read): "left" (null: out of the queue, merged or dropped, whatever its checks did: a tick), "stalled" (a tick),
 * "unread" (watched again) or "watch" (still in the queue, watched until it leaves).
 */
export const watchStep = (st) => (st?.unread ? "unread" : !st ? "left" : st.stalled ? "stalled" : "watch");

/**
 * The queue watch (workflow-template.yml queue-watch): the PRs the dispatcher left in the merge queue (`prs`), read every
 * WATCH_POLL_MS for as long as each stays there. Returns `{tick: true, pr, left: true}` as soon as one leaves the queue,
 * merged or dropped (the dispatcher's merge pass then re-enqueues a drop once, or Blocks, #2683), and
 * `{tick: true, pr, stalled: true}` as soon as one's entry is stalled: no CI began on its queue commit in
 * `stall.queueMs` (queue_stall_minutes), or a required check made no progress (session.mjs hangsOn, logic.mjs queueHangs; the
 * merge pass takes it out and puts it back once, or Blocks). The tick is the job's own workflow_dispatch, which GitHub
 * never holds for approval, unlike the `dequeued` event's run when the queue's bot counts as an outside contributor;
 * that run stays a faster path where it runs. A failed read keeps the PR watched. Past `maxMs` with a PR
 * still in the queue it ticks anyway (`pr: null`): the merge pass reads every PR again and has it watched again.
 * Returns `{tick: false}` only with nothing to watch.
 */
export async function watchQueue(repo, prs, opts, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = WATCH_POLL_MS, maxMs = WATCH_MAX_MS, actionsToken = null, stall = undefined } = {}) {
  const watched = new Set(prs.map(Number).filter((n) => Number.isInteger(n) && n > 0));
  if (!watched.size) return { tick: false };
  // The required checks and their integration: code scanning's runs on the queue's commit are not the gate starting.
  const gate = await requiredCheckSpecs(repo, opts).catch(() => []);
  // The bound for a running check, from the queue's own timeout, read once for the whole watch (as the merge pass does).
  const hungMs = await queueBoundMs(repo, opts);
  // One cache of step history for the whole watch: a step's normal duration is read once.
  const cache = {};
  const start = now();
  const seen = new Set();
  for (;;) {
    let wait = pollMs;
    for (const pr of watched) {
      const st = await queueEntryState(repo, pr, opts, now(), gate, { hungMs, actionsToken, cache, stall }).catch((e) => {
        log(`queue watch: PR #${pr}: unreadable (${Number.isInteger(e?.status) && e.status > 0 ? `HTTP ${e.status}` : "error"}); read again`);
        return { unread: true };
      });
      const step = watchStep(st);
      if (step === "unread") continue;
      if (step === "left") {
        log(`queue watch: PR #${pr}: out of the merge queue; the dispatcher's merge pass runs`);
        return { tick: true, pr, left: true };
      }
      if (step === "stalled") {
        log(`queue watch: PR #${pr}: its queue commit ${String(st.head).slice(0, 7)} ${st.hung ? `has ${hungChecks(st.hung)}, with no progress` : "started no check run"}; the dispatcher's merge pass runs`);
        return { tick: true, pr, stalled: true };
      }
      const what = st.state === "AWAITING_CHECKS" ? (st.waitMs ? "waits on checks" : "has its checks done") : `is ${String(st.state).toLowerCase()}`;
      if (!seen.has(`${pr}:${what}`)) log(`queue watch: PR #${pr}: its entry ${what}; watched until it leaves the queue`);
      seen.add(`${pr}:${what}`);
      if (st.waitMs) wait = Math.min(wait, st.waitMs + 1000);
    }
    // A watch that outlives its bound ticks anyway: the merge pass reads every PR again and has them watched again.
    if (now() - start >= maxMs) return { tick: true, pr: null };
    await sleep(Math.max(1000, wait));
  }
}

/**
 * The wake this dispatcher run arms (workflow-template.yml `wake`): the earliest deadline of the kinds the repository's
 * visibility arms (`isPublic`, logic.mjs wakeKinds) still ahead, unless a wake already queued or sleeping covers it
 * (read from the live jobs' names; an unreadable list arms anyway, since a second sleeper only ticks twice: a
 * `rate-limit` wake too, whose list GitHub's limit itself may refuse: each such run in the window arms a sleeper to
 * the reset, and the wake job's concurrency group keeps only the newest). `firedBy` is the wake whose tick started
 * this run, or null. The sweep's wakes are armed the same way (armSweepWake), with their
 * own `kinds`, where only an armed wake of the kinds in `runs` covers a deadline; every wake's tick runs the dispatcher.
 */
export async function armWake(repo, deadlines, { now = Date.now(), firedBy = null, isPublic = false, kinds = wakeKinds(isPublic), runs = null, readJobs }) {
  if (!nextWake(deadlines, { now, firedBy, kinds })) return null;
  const armed = await readJobs().then(
    (j) => j.wakes.filter((w) => !runs || runs.includes(w.kind)),
    (e) => {
      log(`armed wakes could not be listed (${String(e.message).slice(0, 120)}); arming anyway`);
      return null;
    },
  );
  return nextWake(deadlines, { now, firedBy, armed: armed ?? [], kinds });
}

/**
 * Arm the sweep's own next run, from the sweep or the image job (workflow-template.yml `sweep-wake`, `image-wake`):
 * logs every wait and the wake armed, and sets the job's `wake_at` and `wake_kind` outputs. Only `sweep` waits, minutes
 * each, so on every repository; only an armed `sweep` wake covers one (every wake's tick runs the dispatcher, but only
 * a `sweep` wake's runs the sweep). A run a `sweep` wake started never arms that same deadline again.
 */
export async function armSweepWake(job, deadlines, { repo, payload, eventName, token, now = Date.now() }) {
  let wake = null;
  try {
    if ((deadlines || []).length) wake = await armWake(repo, deadlines, { now, firedBy: firedByWake(eventName, payload), kinds: SWEEP_WAKE_KINDS, runs: SWEEP_WAKE_KINDS, readJobs: () => activePendulumJobs(repo, { token }, { strict: true }) });
  } catch (e) {
    log(`${job}: no wake armed (${String(e.message).slice(0, 120)}); events and the cron run the sweep next`);
  }
  for (const d of [...(deadlines || [])].sort((x, y) => Date.parse(x.at) - Date.parse(y.at))) log(`${job}: due ${d.at}: ${d.kind}${d.issue ? ` #${d.issue}` : ""}`);
  if (wake) log(`${job}: wake armed for ${wake.at} (${wake.kind}${wake.issue ? ` #${wake.issue}` : ""})`);
  setOutput("wake_at", wake?.at ?? "");
  setOutput("wake_kind", wake?.kind ?? "");
  return wake;
}

/**
 * Whether the repository is public: from the event's own repository payload (every Actions event but a schedule carries
 * one), else one read of the repository, made only when a lease or daily-cap deadline would need the answer. Unknown
 * counts as private, which arms only the short kinds.
 */
export async function repoIsPublic(payload, deadlines, readRepo) {
  const known = payload?.repository && typeof payload.repository.private === "boolean" ? !payload.repository.private : null;
  if (known !== null) return known;
  if (!(deadlines || []).some((d) => d.kind === "lease" || d.kind === "daily-cap")) return false;
  return readRepo().then(
    (r) => r?.private === false,
    () => false,
  );
}

/** The wake that started this run: a `workflow_dispatch` whose `wake` input the wake job set; else null. */
export function firedByWake(eventName, payload) {
  return eventName === "workflow_dispatch" ? parseWake(payload?.inputs?.wake) : null;
}

/**
 * Whether a run is worth its reads: every event but an issue closing is. A closed issue is when it was an Objective, and
 * otherwise unless GitHub's own count in the payload says it blocks no issue at all
 * (`issue_dependencies_summary.total_blocking` 0). Its `blocking`, the open ones, is counted a moment after a
 * dependency is added (#1157), so it never decides. A payload with no such count tells nothing, so the run goes ahead.
 */
export function closedIssueTicks(eventName, payload, { objectiveLabel }) {
  if (eventName !== "issues" || payload?.action !== "closed") return true;
  const issue = payload.issue || {};
  if ((issue.labels || []).some((l) => (typeof l === "string" ? l : l?.name) === objectiveLabel)) return true;
  return issue.issue_dependencies_summary?.total_blocking !== 0;
}

/**
 * The Objective numbers an event names (#1023), or null when it names none a tick may stop at:
 * - issues: the issue its label, its creation or its draft is on. Its close is null: the Objectives it blocked are
 *   other issues, and so are a closed Objective's dependents. So is a stop (overlap.mjs STOP_LABELS on, or the
 *   Objective label off): PRs the merge order held behind it go now (#1101).
 * - issue_comment: the Objective commented on (a PR's comment names no branch here: null).
 * - pull_request: none. A merge moves the default branch, so any other In-review PR may be behind or conflict now; a
 *   dequeue may release PRs the merge order held behind it.
 * - pull_request_review: the pendulum/<n> PR's Objective.
 * - check_suite, workflow_run: the pendulum/<n> branch's Objective. The default branch's or a merge group's is null: a
 *   wait for the default branch may be any Objective's.
 * - repository_dispatch WAKE_EVENT: the Objective its `client_payload.issue` names, whose blocker in another
 *   repository closed (wakeBlocked).
 * - schedule, workflow_dispatch (a plain run, a wake, a job's last step, a failed launch) and any other: null.
 * Only this repository's own branches count: a fork's pendulum/<n> is no Objective's.
 */
function eventNames(eventName, payload, objectiveLabel) {
  const repoFull = payload.repository?.full_name ?? "";
  const one = (n) => (Number.isSafeInteger(n) && n > 0 ? [n] : null);
  const label = payload.label?.name;
  const stop = (payload.action === "labeled" && STOP_LABELS.has(label)) || (payload.action === "unlabeled" && label === objectiveLabel);
  if (eventName === "issues") return payload.action === "closed" || stop ? null : one(payload.issue?.number);
  if (eventName === "issue_comment") return payload.issue?.pull_request ? null : one(payload.issue?.number);
  if (eventName === "pull_request") return null;
  if (eventName === "pull_request_review") return one(objectiveOfPr(payload.pull_request, repoFull));
  if (eventName === "check_suite") return one(branchIssue(payload.check_suite?.head_branch));
  if (eventName === "workflow_run") return payload.workflow_run?.head_repository?.full_name === repoFull ? one(branchIssue(payload.workflow_run.head_branch)) : null;
  if (eventName === "repository_dispatch") return payload.action === WAKE_EVENT ? one(payload.client_payload?.issue) : null;
  return null;
}

const labelNames = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));

/**
 * What an Actions tick reads (#1023): `{issues}`, the Objectives its event names (eventNames), or `{full: true}`, every
 * Objective this route takes. Each tick is a new process with nothing cached, so reading every Objective cost a call or
 * more for each, whatever woke it. `listed`: the open Objectives as listed, drafts out; `routes`: this route's;
 * `maxConcurrent`: the repository's cap. GitHub keeps one pending run of the dispatcher (its concurrency group), so an
 * event's run replaces a full tick still pending (a job's last step after its slot freed, an issue closing). A Queued
 * Objective the event does not name, with a slot free, is the start that tick owed: full then. So is one waiting on a
 * single blocker when a check ended on a branch of an Objective that blocks others (#1729). Both read from the
 * listing (its state labels, GitHub's open blocker count), and only to choose what to read: every decision is still on
 * the facts read.
 */
export function tickScope(eventName, payload, { listed = [], routes = () => true, maxConcurrent = Infinity, objectiveLabel = "pendulum:objective" } = {}) {
  const named = eventNames(eventName, payload || {}, objectiveLabel);
  if (!named) return { full: true };
  const running = listed.filter((i) => labelNames(i).includes(PROJECTION.Running.label)).length;
  // A Waiting label lags its last blocker's close by a tick: GitHub's open count says it is ready (#1356).
  const owed = listed.some((i) => !named.includes(i.number) && routes(i) && !labelNames(i).some((l) => STATE_LABELS.includes(l) && l !== PROJECTION.Waiting.label) && !(i.issue_dependencies_summary?.blocked_by > 0));
  // #1729: a check's end on a blocker's branch may be what its waiting dependent starts on (ahead-start.mjs): one with
  // that single open blocker and no stage yet is a start this tick may owe too, read from the listing's counts.
  const quiet = (i) => !labelNames(i).some((l) => STATE_LABELS.includes(l) && l !== PROJECTION.Waiting.label);
  const blocks = (eventName === "check_suite" || eventName === "workflow_run") && listed.some((i) => named.includes(i.number) && i.issue_dependencies_summary?.blocking > 0);
  const ahead = blocks && listed.some((i) => !named.includes(i.number) && routes(i) && quiet(i) && i.issue_dependencies_summary?.blocked_by === 1);
  return (owed || ahead) && running < maxConcurrent ? { full: true, issues: named } : { issues: named };
}

/** How long after its close a closed Objective's finish counts as possibly due on any Actions tick (closedHere, #1038). */
export const DONE_FRESH_MS = 60 * 60_000;
/**
 * The closed Objectives a tick's Done pass reads (#1023, #1038). Each Actions tick is a new process, so each one read
 * costs a comment read. The scheduled tick, and a local loop (`sweep`), read every one in the window. Any other tick
 * reads those whose finish may still be due, judged from the listing: the ones its event names (full or not), the
 * ones still carrying a state label (their tidy is owed: the close's own tick may have been replaced by this one in
 * the dispatcher's concurrency group), and the ones closed within DONE_FRESH_MS of `now` (ms).
 */
export const closedHere = (recent, scope, { sweep = false, now = Date.now() } = {}) =>
  sweep
    ? recent
    : recent.filter((c) => scope.issues?.includes(c.number) || labelNames(c).some((l) => STATE_LABELS.includes(l)) || now - Date.parse(c.closed_at) < DONE_FRESH_MS);
/** The listed Objectives a tick reads (tickScope's `scope`): this route's only, never a local loop's, and of those the ones it names. */
export const tickReads = (listed, scope, routes) => listed.filter((i) => routes(i) && (scope.full || scope.issues.includes(i.number)));

/** The deadline kinds an event or a local loop owns: listed, never slept to on any repository. */
const WAKE_OWNED = new Set(["launch-grace", "review-grace", "checks-grace", "answer-grace", "local-pause"]);

/** The tick's summary (JSON with `json`, else log lines), as main() reports it; returns the summary. */
/** The tick's step summary (Markdown) from its result and reportDispatch's summary: ready, running, today's spend and how it is billed, the skips. */
export const dispatchStepSummary = (result, inputs, summary) =>
  `### Pendulum dispatch\n\nReady: ${result.ready.map((n) => `#${n}`).join(", ") || "none"}  \nRunning: ${result.running} · Spent today: ${spendText({ usd: result.spentToday, unknown: summary.spent_today_unknown_runs, byBilling: summary.spent_today_by_billing })} / $${inputs.dailyUsd}\n\n${result.skipped.map((s) => `- #${s.number}: ${s.reason}`).join("\n")}\n`;

export function reportDispatch(result, inputs, { json = false } = {}) {
  const summary = {
    ready: result.ready,
    running: result.running,
    // Null when today's spend could not be read: shown as unknown, never $0.
    spent_today_usd: Number.isFinite(result.spentToday) ? Math.round(result.spentToday * 100) / 100 : null,
    // Today's runs of unknown cost (usage.mjs UNKNOWN_WHY): beside the known dollars, never in them.
    spent_today_unknown_runs: result.unknownToday ?? 0,
    // Today's known dollars by billing (usage.mjs BILLING): per use on a key, on a subscription, Copilot credits, not recorded.
    spent_today_by_billing: result.billingToday ?? {},
    daily_usd: inputs.dailyUsd,
    max_concurrent: inputs.maxConcurrent,
    skipped: result.skipped,
    blocking_source: result.relationSource,
    reset: result.reset,
    done: result.done,
    stopped: result.stopped,
    restarted: result.restarted,
    vanished: result.vanished,
    relaunched: result.relaunched,
    relaunches_used: result.relaunchesUsed,
    paused: result.paused,
    sent_back_to_rebase: result.sentBack,
    order_waits: result.orderHeld,
    next_parts: result.nextParts,
    merged: result.merged,
    branches_updated: result.updated,
    merge_queue: result.queue,
    project: result.project,
  };
  if (json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    log(`objectives ready: ${result.ready.length ? result.ready.map((n) => `#${n}`).join(", ") : "none"}${result.reason ? ` (${result.reason})` : ""}${result.usageError ? ` [usage unreadable: ${result.usageError}]` : ""}`);
    log(`running: ${result.running}, spent today: ${spendText({ usd: result.spentToday, unknown: summary.spent_today_unknown_runs, byBilling: summary.spent_today_by_billing })} of $${inputs.dailyUsd}, blocking from ${result.relationSource}, board: ${result.project ?? "none (labels)"}, merge queue: ${result.queue ? "on (a conflicting PR goes back to the worker once)" : "off (a behind or conflicting PR goes back to the worker once)"}`);
    for (const n of result.vanished) log(`  #${n}: Running with no job alive; Blocked`);
    for (const n of result.relaunched || []) log(`  #${n}: its stage was lost to a network failure or vanished; relaunched`);
    for (const n of result.relaunchesUsed || []) log(`  #${n}: its stage ended on its network with its relaunches used; Blocked`);
    for (const n of result.paused || []) log(`  #${n}: paused; the local machine holding it is away, and its serve resumes it`);
    for (const n of result.sentBack) log(`  #${n}: behind the default branch; sent back to rebase`);
    for (const s of result.skipped) log(`  skip #${s.number}: ${s.reason}`);
    if (result.ms) log(`dispatch timing: ${timingLine(result.ms)}`);
  }
  return summary;
}

/**
 * The cross-wake job (#1502): on an issue closing, on every route, wake the Objectives it blocks in other repositories
 * (wakeBlocked), and nothing more. Its own job, outside the dispatcher's concurrency group, where GitHub keeps one pending
 * run and a merge's other events (pull_request, check_suite, workflow_run) would replace the close's run and lose its
 * wake. GitHub's count in the payload (`total_blocking` 0) skips a close that blocks nothing before any token is minted.
 * The blocked issues are read with an App token for every repository its installation covers (issues read), since the
 * job token sees no other private repository; the job token is the fallback.
 */
async function crossWake(inputs, { dryRun = false }) {
  const { readFileSync } = await import("node:fs");
  let payload = {};
  try {
    payload = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
  } catch {
    payload = {};
  }
  const number = process.env.GITHUB_EVENT_NAME === "issues" && payload.action === "closed" && Number.isSafeInteger(payload.issue?.number) ? payload.issue.number : null;
  if (!number) return log("cross-wake: not an issue closing; nothing to wake");
  if (payload.issue.issue_dependencies_summary?.total_blocking === 0) return log(`issue #${number} closed: it blocks no issue; nothing to wake`);
  if (dryRun) return log(`issue #${number} closed: a dry run wakes nothing`);
  const repo = repoOf(inputs.repo);
  const keyed = !!(inputs.appId && inputs.appPrivateKey);
  let reader = null;
  if (keyed) {
    reader = await mintInstallationToken({ appId: inputs.appId, privateKey: inputs.appPrivateKey, owner: repo.owner, repo: repo.name, permissions: { issues: "read" }, everyRepository: true }).then(
      (m) => (mask(m.token), m.token),
      (e) => (log(`issue #${number} closed: no App token to read its dependents (${String(e?.message || e).slice(0, 120)}); reading with the job token, which sees no other private repository`), null),
    );
  }
  const mint = keyed ? (r) => mintInstallationToken({ appId: inputs.appId, privateKey: inputs.appPrivateKey, owner: r.owner, repo: r.name, permissions: { contents: "write" } }).then((m) => (mask(m.token), m)) : null;
  await wakeBlocked(repo, number, { reads: { token: reader || inputs.githubToken || null }, objectiveLabel: inputs.objectiveLabel, mint });
}

// Whether main() has written this tick's picks (the `issues` output): a later failure never overwrites them.
let picksWritten = false;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const inputs = resolveInputs({ args });
  if (!inputs.repo) throw new Error("--repo OWNER/NAME (or GITHUB_REPOSITORY) is required");
  if (args.cross_wake !== undefined) return crossWake(inputs, { dryRun: args.dry_run === "true" });
  if (args.watch !== undefined) {
    const token = await appToken(inputs);
    let prs = [];
    try {
      prs = JSON.parse(String(args.watch || "[]"));
    } catch {
      prs = [];
    }
    const r = await watchQueue(repoOf(inputs.repo), Array.isArray(prs) ? prs : [], { token }, { actionsToken: inputs.githubToken || null, stall: inputs.stall });
    setOutput("tick", r.tick ? "true" : "false");
    return;
  }
  const { readFileSync } = await import("node:fs");
  let payload = {};
  try {
    payload = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
  } catch {
    payload = {};
  }
  const eventName = process.env.GITHUB_EVENT_NAME || "";
  const nothing = () => {
    for (const [k, v] of [["issues", []], ["count", "0"], ["reason", ""], ["queue_watch", ""], ["wake_at", ""], ["wake_kind", ""], ["image_owed", ""]]) setOutput(k, v);
  };
  if (!closedIssueTicks(eventName, payload, { objectiveLabel: inputs.objectiveLabel })) {
    log(`issue #${payload.issue?.number} closed: not an Objective and blocks none; nothing to do now (a card it left on the board moves to Done at the next scheduled tick)`);
    nothing();
    return;
  }
  const token = await appToken(inputs);
  const failedLaunch = eventName === "workflow_dispatch" && /^[1-9]\d{0,9}$/.test(String(payload?.inputs?.failed_launch ?? "")) ? Number(payload.inputs.failed_launch) : null;
  // The tick reads what its event names (tickScope), with the job token where no App permission is needed (#1023).
  const result = await dispatch(inputs, { token, dryRun: args.dry_run === "true", failedLaunch, event: eventName ? { name: eventName, payload } : null, jobToken: inputs.githubToken || null }).finally(() =>
    // The tick's decision calls outside a stage that no record carried (the merge pass's edit and comment checks, an
    // answer check with no verdict): the dispatcher's decisions comment, before the job ends (decision-spend.mjs).
    flushDecisionSpend(repoOf(inputs.repo), { token }, { role: "dispatcher", dryRun: args.dry_run === "true" }),
  );
  const summary = reportDispatch(result, inputs, { json: !!args.json });
  // With a cloud sandbox the matrix also carries the sweep's re-launches; the launcher decides each one's stage.
  const named = [...result.ready, ...(result.relaunch || [])];
  for (const n of result.relaunch || []) if (!result.relaunched?.includes(n)) log(`  #${n}: its launch was lost; launching again`);
  setOutput("issues", named);
  picksWritten = true;
  setOutput("count", String(named.length));
  setOutput("reason", result.reason || "");
  // A narrowed tick's list holds only what it read: it would replace a full tick's pending watch (#1023).
  setOutput("queue_watch", result.narrowed ? "" : watchOutput(result.queueWatch));
  // The dispatcher's own next tick: never from a dry run or a run named for one issue (it saw only that issue).
  const waits = result.deadlines || [];
  let wake = null;
  let kinds = null;
  if (args.dry_run !== "true" && !inputs.issue && waits.length) {
    const firedBy = firedByWake(eventName, payload);
    const isPublic = await repoIsPublic(payload, waits, () => getRepo(repoOf(inputs.repo), { token }));
    kinds = wakeKinds(isPublic);
    wake = await armWake(repoOf(inputs.repo), waits, { firedBy, isPublic, readJobs: () => activePendulumJobs(repoOf(inputs.repo), { token: inputs.githubToken || token }, { strict: true }) });
  }
  // Every wait, and whose it is: a wake's, its owner's (an event, a local loop), or on a private repository the cron's.
  const whose = (d) => (WAKE_OWNED.has(d.kind) ? " (its owner's; the cron is the backstop)" : kinds && !kinds.includes(d.kind) ? " (a long wait on a private repository: events and the cron)" : "");
  for (const d of [...waits].sort((x, y) => Date.parse(x.at) - Date.parse(y.at))) log(`  due ${d.at}: ${d.kind}${d.issue ? ` #${d.issue}` : ""}${whose(d)}`);
  if (wake) log(`wake armed for ${wake.at} (${wakeKindText(wake)}${wake.issue ? ` #${wake.issue}` : ""})`);
  setOutput("wake_at", wake?.at ?? "");
  setOutput("wake_kind", wake ? wakeKindText(wake) : "");
  // On the sandbox route, an image build an earlier day left owed runs on this tick (the image job's `if:`): the
  // first tick of the UTC day, an event's or a wake's (never a pull request's or a review's: those runs read the
  // workflow from the PR), not GitHub's nightly cron alone.
  let owed = false;
  if (inputs.sandbox && args.dry_run !== "true" && !inputs.issue && imageTickEvent(eventName)) {
    owed = await imageOwedNow(repoOf(inputs.repo), { refresh: inputs.imageRefresh, dailyMinutes: inputs.imageDailyMinutes }, { token }).catch((e) => {
      log(`the image record could not be read (${String(e.message).slice(0, 120)}); no owed build this tick`);
      return false;
    });
    if (owed) log("the image is owed a build of the default branch's head (an earlier day left it unbuilt); the image job builds it now");
  }
  setOutput("image_owed", owed ? "true" : "");
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, dispatchStepSummary(result, inputs, summary));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    // GitHub's primary rate limit spent (lib/github.mjs, this process does not wait for it): no failure, the tick starts
    // nothing, said once, and a wake at the reset (rateLimitRetryAt) dispatches again. Picks already written stand (dispatch() marked them
    // Running): only the wake is added.
    if (e?.code === RATE_LIMIT_SPENT && Number.isFinite(e.resetAt)) {
      log(rateLimitLine(e.resetAt));
      const wake = [["wake_at", new Date(rateLimitRetryAt(e.resetAt, Date.now())).toISOString()], ["wake_kind", "rate-limit"]];
      for (const [k, v] of picksWritten ? wake : [["issues", []], ["count", "0"], ["reason", rateLimitLine(e.resetAt)], ["queue_watch", ""], ...wake, ["image_owed", ""]]) setOutput(k, v);
      return;
    }
    process.stderr.write(`[pendulum] dispatch failed: ${e.message}\n`);
    process.exit(1);
  });
}
