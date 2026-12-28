// What a pass does once reconcile (lib/reconcile.mjs) has named the Objective's next action: a stage's start under
// the lease, and the actions that are the same on every route (the merge, a branch update, a send-back's notice, a
// Block, a merged part's next part, a finished Objective's issue). Every pass calls these, so the merge has one caller
// and a refusal one meaning, whoever met it.
import { addLabels, checkRuns, commitStatuses, findPr, getIssue, getPr, getPrSettled, graphql, listComments, listTimeline, markReady, ownHeadPrs, prComment, primeWriters, removeLabel, requiredChecks, rest, reviewThreads, statusChecks, strictUpToDate, textChangedIn, transientError, updatePrBranch, githubNow } from "./github.mjs";
import { DRAFT_LABEL } from "./activation.mjs";
import { beginActive, endActive } from "./active.mjs";
import { draftedOf } from "./attention.mjs";
import { isChoiceLabel } from "./choice.mjs";
import { log } from "./inputs.mjs";
import { applyStop, dropDropped, heldText } from "./stop.mjs";
import { STATES, closingBook, exitReadBack, exitsOf, holds, later, leaseOf, ledgerOf, prFact, project, readFacts, reconcile, releaseLease, renewLease, self, takeLease, writeExit, writes, LEASE_RENEW_MS, renewEvery, renewalNext } from "./reconcile.mjs";
import { applyExit, mergeBlockReason, mergeReadyOne, rebaseBlock, rebaseNotice } from "./session.mjs";
import { bookLedger } from "./handoff.mjs";
import { REBASE_LIMIT, REVIEW_LABEL, evaluateChecks } from "./logic.mjs";
import { finishedAt, orderGate, orderWaitOn, orderWaitReason } from "./overlap.mjs";
import { drive } from "./steps.mjs";
import { askAhead, sameMoment } from "./moment.mjs";
import { branchUpdated, endUpdates } from "./updates.mjs";

/** The actions that start each stage. A send-back is a work stage's (its rebase); an answer pass is the stage its decision names. */
const STARTS = { work: new Set(["start work", "send back"]), review: new Set(["start review"]) };

/**
 * Whether a `stage` ("work", "review") starts on the Objective, from its facts and reconcile's decision: "go" when this
 * pass's own lease names the start (the pass that picked it holds the lease for it: the dispatcher's job, a local
 * loop's stage), or when reconcile names this stage's start; `{wait}` while another holder's lease runs out (its
 * expiry, ms); else `{skip}` with why. The one check a stage makes of who owns the Objective. `route`: the stage's
 * (reconcile.mjs self). A stage on another route than the Objective's skips `quiet`: it writes nothing on the Objective,
 * so its issue shows only the stages that ran.
 */
export function startVerdict({ facts, decision, stage, route }) {
  // Routing is a person's (the pendulum:local label): another route's stage starts nothing on a local loop's Objective.
  if (route !== "local" && facts.issue.local) return { skip: "a pendulum:local Objective: its local loop runs it", quiet: true };
  const { lease } = facts;
  // A pick's lease naming this stage's start is the stage's to take over, whoever picked it and whenever (a launch a
  // later run named again, a job that waited long for its runner): takeLease adopts it, keeping its `since`.
  if (lease && !lease.unread && lease.action === `start ${stage}`) return "go";
  // A stage of this kind lost with its lease on the runners or a sandbox (expired, no exit record since): the stage
  // starting now is its relaunch, or the launch that was named again.
  if (decision.lost && lease && !lease.unread && !lease.live && lease.route !== "local" && lease.action === stage) return "go";
  // This pass's own lease for the stage, live or not: the stage is its own.
  if (lease && !lease.unread && lease.holder === facts.holder && (lease.action === `start ${stage}` || lease.action === stage || (lease.action === "answer pass" && decision.action === "answer pass" && decision.stage === stage))) return "go";
  if (decision.action === "wait" && decision.event === "lease") return { wait: decision.until, holder: lease.holder };
  if (STARTS[stage].has(decision.action) || (decision.action === "answer pass" && decision.stage === stage)) return "go";
  return { skip: `${decision.state}: ${decision.why}` };
}

/** How often a stage's start reads a lease it waits on. */
const LEASE_POLL_MS = 10_000;
/** How often it reads one it has already found held once. */
const LEASE_WAIT_MS = 60_000;

/**
 * A stage's start: the Objective's facts read, reconciled, and, when the stage is the one to start (startVerdict), its
 * lease taken for the stage and its state drawn. Another holder's lease is waited out, the facts read again at each
 * look, for as long as the stage has (`left()`: the milliseconds to its deadline): once the holder is done the facts
 * say whether this stage starts or has nothing to do. At the deadline with the lease still held it ends `waiting`
 * (`{skip, waiting}`: the wait its exit record carries, over at once), so reconcile starts the stage again when the
 * lease is free and the Objective is never left with no stage and no record. Returns `{ok, facts, decision, who}` or
 * `{skip, quiet}` (why the stage does nothing; `quiet`, it writes nothing on the Objective: startVerdict). `read`: what
 * the stage has read already (readFacts).
 */
export async function beginStage(repo, issue, stage, opts, { read = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = githubNow, left = () => Infinity } = {}) {
  const who = self();
  let seen = null;
  let given = read;
  for (;;) {
    const facts = await readFacts(repo, issue, opts, { ...given, holder: who.holder });
    // What the stage read before it waited is stale by its next look: only the settings (label, max_parts) are kept.
    given = { label: read.label, maxParts: read.maxParts };
    const decision = reconcile(facts);
    let verdict = startVerdict({ facts, decision, stage, route: who.route });
    let held = facts.lease;
    if (verdict === "go") {
      const took = await takeLease(repo, issue, { ...who, action: stage }, opts, { adopt: (l) => l.action === `start ${stage}` });
      if (took.ok) {
        beginActive(repo, issue, stage, facts, who.holder, opts);
        await project(repo, issue, stage === "review" ? "In review" : "Running", opts, { labels: facts.labels, note: log });
        return { ok: true, facts, decision, who };
      }
      if (took.unread) return { skip: "who holds the Objective could not be read" };
      held = took.other;
      verdict = { wait: held.expires, holder: held.holder };
    }
    if (verdict.skip) return { skip: verdict.skip, ...(verdict.quiet ? { quiet: true } : {}) };
    if (left() <= 0) return { skip: `${held.holder} held it for ${held.action} to this stage's deadline`, waiting: { event: "lease", on: held.holder, until: new Date(now()).toISOString() } };
    if (seen?.holder !== held.holder || seen.action !== held.action) log(`#${issue}: ${held.holder} holds it for ${held.action}; waiting for its release`);
    // The first looks come quickly (a pass's short lease), later ones once a minute (a stage's long one).
    await sleep(Math.max(1000, Math.min(seen ? LEASE_WAIT_MS : LEASE_POLL_MS, held.expires - now() + 1000, left())));
    seen = held;
  }
}

/** Whether `lease` is the pick (`start <stage>`) of the pass whose stage `holder` is (stageHolder), off the local route. */
const ownPick = (lease, stage, holder) => !!lease && !lease.unread && lease.route !== "local" && lease.action === `start ${stage}` && holds(holder, lease.holder);

/**
 * Whether a stage that meets a person's stop (`stop`, stop.mjs stopCause) before it begins ends its pick (takePick):
 * only when the Objective's `lease` is still the pick of the pass that started this stage (`who`: its holder and route,
 * reconcile.mjs self), live or expired, and never a local loop's (its loop ends its own lease: local.mjs leaseEnd) nor
 * another run's. Not for a closed issue with no exit record (`exits`, null when unread): Done with none, it needs no
 * stop on record, which the Done pass would follow with a finish card and a `finished` record.
 */
export function pickEnds({ lease, exits, stop, stage, who }) {
  if (who.route === "local") return false;
  if (stop === "closed" && !exits?.length) return false;
  return ownPick(lease, stage, who.holder);
}

/**
 * A stage that meets a person's stop (stop.mjs stopCause) before it begins, on an Objective still under its own pick
 * (pickEnds), takes that pick over, so it ends as a stopped stage ends: a `stopped` exit record, and its lease released
 * once that reads back (endLease). Left alone, the pick's lease expires with no exit record since, which reconcile
 * reads as a lost stage, and no pass applies the lost-stage rule while the stop stands (#1326). Returns the holder it
 * took the lease as (`who`, as beginStage's), or null when it has no pick to end, or the take adopted none (a lease it
 * wrote afresh is released again, so no record follows it).
 */
export async function takePick(repo, issue, stage, stop, opts, { now = githubNow } = {}) {
  const who = self();
  if (who.route === "local") return null;
  const writersKnown = await primeWriters(repo, opts);
  const comments = await listComments(repo, issue, opts);
  const lease = leaseOf(comments, issue, now(), { writersKnown });
  if (!pickEnds({ lease, exits: exitsOf(comments, issue, { writersKnown }).records ?? null, stop, stage, who })) return null;
  const took = await takeLease(repo, issue, { ...who, action: stage }, opts, { now, adopt: (l) => ownPick(l, stage, who.holder) });
  if (took.ok && took.adopted) return who;
  if (took.ok) await releaseLease(repo, issue, who.holder, opts);
  return null;
}

/**
 * Keep this stage's lease alive while it runs: renewed every LEASE_RENEW_MS (a failed renewal sooner: renewEvery), unless its parent holds and renews it (a
 * local loop's stage: PENDULUM_LEASE_HOLDER on the local route). A renewal that finds another holder calls `onLost`.
 * Returns `stop()`, which ends the renewals (awaited: none writes after it).
 */
export function keepLease(repo, issue, who, action, opts, { onLost = () => {}, env = process.env, renewMs = LEASE_RENEW_MS } = {}) {
  if (who.route === "local" && env.PENDULUM_LEASE_HOLDER) return async () => {};
  return renewEvery(
    () =>
      renewLease(repo, issue, { ...who, action }, opts).then(
        (r) => {
          if (!r.ok && !r.unread) onLost(r.lost);
          return renewalNext(r);
        },
        (e) => {
          log(`#${issue} lease: ${String(e?.message || e).slice(0, 120)}; tried again in a minute`);
          return "retry";
        },
      ),
    { everyMs: renewMs },
  );
}

/** How long a stage waits before it reads its exit record back a second time (endLease). */
export const READ_BACK_RETRY_MS = 3000;

/**
 * Release this stage's lease as it ends, unless its parent holds it (keepLease): a local loop releases its own. A stage
 * that ends on an exit (`exit`: `{kind, stage}`, its kind one of EXIT_KINDS) releases it only once that exit record
 * reads back (exitReadBack), read a second time after READ_BACK_RETRY_MS when the first read does not show it; else
 * the lease stays and expires into the lost-stage rule, which relaunches or Blocks it, never an Objective left with no
 * lease and no record. Whatever becomes of the lease, the stage is over, so its `pendulum:active` label comes off first
 * (active.mjs), while no other stage can have begun. Returns whether it released it. `readBack`, `release` and `off` are the GitHub calls (a test's own).
 */
export async function endLease(repo, issue, who, opts, { env = process.env, exit = null, readBack = exitReadBack, release = releaseLease, off = endActive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  await off();
  if (who.route === "local" && env.PENDULUM_LEASE_HOLDER) return false;
  if (exit) {
    let read = await readBack(repo, issue, who.holder, exit, opts);
    if (!read) {
      await sleep(READ_BACK_RETRY_MS);
      read = await readBack(repo, issue, who.holder, exit, opts);
    }
    if (!read) {
      log(`#${issue}: its \`${exit.kind}\` exit record did not read back; the lease stays and expires into the lost-stage rule`);
      return false;
    }
  }
  await release(repo, issue, who.holder, opts).catch((e) => log(`#${issue} lease: ${String(e?.message || e).slice(0, 120)}`));
  return true;
}

/** The actions the merge order may hold (ordered): each takes the lease itself, once nothing does. */
const ORDERED = new Set(["update branch", "send back"]);
/**
 * Whether act asks for the Objective's lease itself (`ctx.lease`) on the way to `action`'s first write: a merge, and
 * what the merge order may hold. Any other action that writes is done under a lease its caller holds; one that writes
 * nothing needs none.
 */
export const leasesItself = (action) => action === "merge" || ORDERED.has(action) || !writes(action);

/**
 * Do what reconcile named, for the actions that are the same on every route. The caller holds the Objective's lease,
 * or, for a merge, a branch update or a send-back, gives `ctx.lease`: an async function that takes it when first called
 * (true once held), which the merge call asks before its first write and this asks before any other: a PR the merge
 * order holds is read under no lease (#1681).
 *  - "merge": the one merge call (session.mjs mergeReadyOne, `ctx.merge` its options). Its answer goes back into the
 *    facts and reconcile says what it means: a wait, the review again, a branch update, a send-back, a Block. A merged
 *    PR is read again, and its merge followed (the next part, the finish).
 *  - "update branch": GitHub merges the base into the PR's branch; refused, the facts say it conflicts, and reconcile
 *    sends it back or Blocks. A sibling ahead in the merge order holds it, as it holds the merge (ordered).
 *  - "send back": the rebase notice on the PR (the work stage it starts is the pass's own to start), unless a sibling
 *    ahead in the merge order conflicts with it (ordered); with `ctx.deferSendBack` nothing is decided or written (a
 *    review stage's end: the dispatcher's next pass sends it back). With `ctx.deferNotice` the notice is not posted but
 *    returned (`notice`, `{pr, body}`): the dispatcher posts it as the stage starts, which may be a later tick (#1642).
 * A hold by the merge order is a wait: `{action: "wait", held}`, `held` the hold (overlap.mjs orderSteps).
 *  - "block": the Block, with its exit record (session.mjs applyExit).
 *  - "ask": the merge pass's Question on the PR (session.mjs conversationSteps "ask"): the PR drafted, its exit record
 *    (applyExit), and the review request to `notify`; only a maintainer's answer and ready mark take it on.
 *  - "hold": an open blocker's hold on a started Objective: left as a stop leaves it (stop.mjs applyStop), with a
 *    `stopped` exit record, so it goes on from its branch and PR once every blocker has closed.
 *  - "next part": the merged part's branch deleted and its merge recorded as followed, so the next part starts.
 *  - "finish": the Objective's issue closed when its last PR's merge left it open.
 * A merge followed (a next part, a finish, the split's cap) books its claim on the plan ledger first (`decision.books`,
 * handoff.mjs bookLedger): only a merge books, and a booking written twice changes nothing. It also ends the issue's
 * line on Pendulum's updates of that PR, and each branch update is recorded and counted with the PR's other moves onto
 * the default branch (a send-back's rebase is recorded by the stage that makes it): from the second with no merge
 * between, that line says so (updates.mjs). Neither decides anything.
 * Returns `{action, state, how, report, applied, retry}`: the action finally taken and the state it leaves; `how`, the
 * merge call's answer; `applied`, a Block's or a Question's `{exit, reason}`; `retry`, GitHub failed for now and the next pass tries;
 * `sendBack`, a send-back's `{n, limit}` (which of the rebase_limit window's send-backs it is; none for one that does not count).
 * `ctx`: `prData` (the PR as GitHub returned it), `notify`, `stage`, `rebase` (`{recent, already, stuck, record,
 * since}`, session.mjs rebaseMarkers), `rebaseLimit`, `merge`, `deferSendBack`, `deferNotice`, `drawn` (endStage's
 * drawing of the state, a promise that never rejects, which a merge waits for before what follows it).
 */
export async function act(repo, issue, facts, decision, ctx, opts) {
  const { prData = null, notify = "", stage = "dispatch" } = ctx;
  const out = { action: decision.action, state: decision.state, why: decision.why };
  if (decision.followed && decision.books?.length) await bookLedger(repo, issue, decision.followed, decision.books, opts);
  // A merged PR's merge followed: the issue's line on Pendulum's updates of it, if any, says it merged (updates.mjs).
  if (decision.followed) await endUpdates(repo, issue, { prNumber: decision.followed, mergedAt: facts.pr?.number === decision.followed ? (facts.pr.mergedAt ?? null) : null }, opts, { log });
  const again = (next, more = {}) => act(repo, issue, next, reconcile(next), ctx, opts).then((r) => ({ ...r, ...more }));
  switch (decision.action) {
    case "merge": {
      const report = {};
      // A pass that does not hold the lease yet (`ctx.lease`) takes it only when the merge call comes to a write: a PR
      // that waits (on its checks, the queue, a person) is read under no lease, so a waiting PR writes nothing a tick.
      // Whatever it answers or throws, the state its caller draws beside it (`ctx.drawn`) is drawn before anything that draws another.
      const how = await mergeReadyOne(repo, { ...ctx.merge, issue, prNumber: facts.pr.number, report, lease: ctx.lease ?? null }, opts).finally(() => ctx.drawn);
      if (how === "merged")
        return afterMerge(async () => {
          if (ctx.lease && !(await ctx.lease())) return { ...out, action: "wait", how, report };
          const pr = await getPr(repo, facts.pr.number, opts);
          return again({ ...facts, pr: prFact(pr), merge: null }, { how, report });
        });
      const next = { ...facts, merge: { how, report, reason: report.reason ?? mergeBlockReason(how, report) } };
      const d = reconcile(next);
      // A merge is asked for once a pass: an answer reconcile reads as "merge" again would loop.
      if (d.action === "merge") return { ...out, action: "wait", how, report };
      if (!leasesItself(d.action) && ctx.lease && !(await ctx.lease())) return { ...out, action: "wait", how: "lease", report };
      return act(repo, issue, next, d, ctx, opts).then((r) => ({ ...r, how, report }));
    }
    case "update branch": {
      const held = await ordered(repo, issue, facts, ctx, "merge", opts);
      if (held) return { ...out, ...held };
      if (ctx.lease && !(await ctx.lease())) return { ...out, action: "wait", how: "lease", retry: "lease" };
      try {
        await updatePrBranch(repo, facts.pr.number, opts);
        log(`  #${issue}: PR #${facts.pr.number} was behind its base; branch updated by GitHub`);
        // Recorded and counted with Pendulum's other moves of the PR; from the second with no merge between, the issue says so.
        await branchUpdated(repo, issue, { prNumber: facts.pr.number, branch: prData?.base?.ref, on: "behind", from: prData?.head?.sha ?? facts.pr.head ?? null, after: waitedFor(facts, issue) }, opts, { log, notify });
        return { ...out, updated: true };
      } catch (e) {
        if (transientError(e)) {
          log(`  #${issue}: update-branch failed for now (${String(e.message).slice(0, 120)}); the next pass tries again`);
          return { ...out, action: "wait", retry: "update-branch" };
        }
        // GitHub refused: a worker rebases it instead, under the send-back's rules.
        log(`  #${issue}: update-branch failed (${String(e.message).slice(0, 120)}); a worker rebases it instead`);
        return again({ ...facts, merge: { how: "conflict", report: {} } });
      }
    }
    case "send back": {
      if (ctx.deferSendBack) return { ...out, dirty: true };
      const held = await ordered(repo, issue, facts, ctx, "rebase", opts);
      if (held) return { ...out, ...held };
      if (ctx.lease && !(await ctx.lease())) return { ...out, action: "wait", how: "lease", retry: "lease" };
      // Overtaken: another PR merged while this one was not finished (overlap.mjs), so this rebase counts toward no limit.
      const read = facts.read?.comments ?? null;
      // So does the move of an Objective built ahead onto the default branch (`restack`, #1729).
      const overtaken = decision.restack === true || (!!read && !finishedAt(read, issue, facts.pr.head));
      // Its record names what the rebase waited on, which the rebase stage's record of its move carries (updates.mjs moveRecorder).
      const notice = !ctx.rebase?.already && prData ? { pr: facts.pr.number, body: rebaseNotice(issue, prData, ctx.rebase?.recent ?? 0, ctx.rebaseLimit, waitedFor(facts, issue), overtaken, decision.restack === true) } : null;
      if (notice && !ctx.deferNotice) await prComment(repo, notice.pr, notice.body, opts);
      // Which send-back of the rebase_limit window this is, as its notice says (serve's tick line names it).
      return { ...out, sentBack: true, ...(notice && ctx.deferNotice ? { notice } : {}), ...(overtaken ? {} : { sendBack: { n: (ctx.rebase?.recent ?? 0) + 1, limit: ctx.rebaseLimit ?? REBASE_LIMIT } }) };
    }
    case "block": {
      const applied = decision.rebase
        ? await applyExit(repo, { maxParts: facts.maxParts, ...rebaseBlock({ issue, pr: prData, why: decision.rebase, record: ctx.rebase?.stuck || ctx.rebase?.record, since: ctx.rebase?.since, notify, stage, limit: ctx.rebaseLimit }) }, opts)
        : await applyExit(repo, { maxParts: facts.maxParts, issue, pr: decision.followed ? null : prData, exit: "blocked", reason: decision.reason ?? facts.merge?.reason ?? decision.why, cause: decision.cause, followed: decision.followed ?? null, fix: decision.fix ?? null, next: decision.next ?? null, notify, stage }, opts);
      return { ...out, state: "Blocked", applied: { ...applied, cause: decision.cause } };
    }
    case "ask": {
      // A Question on the PR (#1190): the PR a draft until a maintainer answers and marks it ready, so the next pass is
      // a person's. A PR GitHub would not draft Blocks instead (applyExit).
      const applied = await applyExit(repo, { maxParts: facts.maxParts, issue, pr: prData ?? { number: facts.pr.number }, exit: "question", reason: decision.reason ?? facts.merge?.reason ?? decision.why, notify, stage }, opts);
      log(`  #${issue}: ${applied.exit === "question" ? "Question" : "Blocked"}: ${applied.reason}`);
      return applied.exit === "question" ? { ...out, state: "Question", applied } : { ...out, state: "Blocked", applied: { ...applied, cause: "pendulum" } };
    }
    case "hold": {
      // An open blocker holds a started Objective (#1467) as a person's stop does (stop.mjs applyStop): its PR out of
      // the merge queue and a draft without the review label, so nothing merges or reviews it. The `stopped` record
      // comes first, as a stopped stage's does (session.mjs stoppedEnd): from it reconcile reads Queued, which goes on
      // from the branch and the PR once every blocker has closed, and never a delivery whose PR a person drafted. A
      // step GitHub refused then leaves the PR ready, which reconcile holds again: the next pass tidies it.
      if (facts.exits.at(-1)?.kind !== "stopped") await writeExit(repo, issue, { kind: "stopped", stage, pr: facts.pr?.number ?? null, reason: heldText(facts.issue.blocked) }, opts);
      const failed = await applyStop(repo, issue, { pr: prData ?? undefined }, opts);
      if (failed.length) return { ...out, action: "wait", retry: "hold" };
      log(`  #${issue}: held, ${decision.why}${facts.pr?.state === "open" ? `; PR #${facts.pr.number} is a draft until then` : ""}`);
      return { ...out, state: "Queued" };
    }
    case "next part":
      await rest(`repos/${repo.full}/git/refs/heads/${encodeURIComponent(`pendulum/${issue}`).replace(/%2F/g, "/")}`, { ...opts, method: "DELETE" }).catch((e) => {
        if (![404, 422].includes(e.status)) throw e;
      });
      // The heads the merged part's takes kept (logic.mjs droppedRef) are no next part's: best effort.
      await dropDropped(repo, issue, opts).catch((e) => log(`  #${issue}: the heads its takes kept were not deleted: ${String(e?.message || e).slice(0, 120)}`));
      await writeExit(repo, issue, { kind: "followed", stage, followed: decision.followed, reason: decision.reopened ? `PR #${decision.followed} merged and a person reopened the issue; new work starts from the default branch` : `PR #${decision.followed} merged; the next part starts from the default branch` }, opts);
      await project(repo, issue, "Queued", opts, { labels: facts.labels, note: log });
      log(`  #${issue}: ${decision.reopened ? `reopened after PR #${decision.followed} merged; new work is queued` : `split part PR #${decision.followed} merged; the next part is queued`}`);
      return out;
    case "finish":
      if (facts.issue.open) {
        const how = await drive(closeSteps(), (s) => (s.read ? getIssue(repo, issue, opts) : rest(`repos/${repo.full}/issues/${issue}`, { ...opts, method: "PATCH", body: { state: "closed", state_reason: "completed" } })));
        log(`  #${issue}: PR #${decision.followed} merged${how === "closed" ? " and left its issue open; closed as completed" : "; its issue is closed"}`);
      }
      return out;
    default:
      return out;
  }
}

/**
 * Why an Objective a person stopped in review goes to a worker when it is resumed, or null: it goes back to its review
 * (#1706). `was`: the record its review stood on (reconcile.mjs stoppedInReview); `events`: its issue's timeline;
 * `label`: the Objective label. As steps (steps.mjs, answered by reviewBackIO), each read only while every fact before it
 * is good: `{read: "drafted"}` (attention.mjs draftedOf of the PR), `{read: "pr"}` (settled), `{read: "edited"}` (when
 * the issue's body was last edited, null for never), `{read: "threads"}` and `{read: "checks"}` (logic.mjs
 * evaluateChecks). A read that fails is never taken as good. A PR Pendulum did not draft for this stop is a person's. A
 * blocker added since the delivery is one the PR was not built on, so a hold for it (act "hold") always ends at a worker.
 */
export function* reviewBackSteps({ was, events, label }) {
  const stop = (events || []).findLast((e) => (e?.event === "labeled" && e.label?.name === DRAFT_LABEL) || (e?.event === "unlabeled" && e.label?.name === label))?.created_at;
  if (!later(stop, was.at)) return "no person stopped it since its delivery";
  if (events.some((e) => e?.event === "blocked_by_added" && later(e.created_at, was.at))) return "a Blocked-by dependency was added since its delivery";
  if (later(textChangedIn(events, isChoiceLabel), stop)) return "its issue was edited since the stop";
  try {
    const drafted = yield { read: "drafted" };
    if (!drafted?.own || !later(drafted.at, stop)) return "its PR was not made a draft by the stop";
    const pr = yield { read: "pr" };
    if (pr?.state !== "open" || pr.mergeable !== true) return "its PR conflicts with its base, or GitHub does not say it merges";
    if (later(yield { read: "edited" }, stop)) return "its issue was edited since the stop";
    if ((yield { read: "threads" }).some((t) => !t.resolved && !t.noFinding)) return "its PR has open review threads";
    if ((yield { read: "checks", sha: pr.head.sha }).failed.length) return "a check fails on its PR";
  } catch (e) {
    return `whether its review can go on could not be read (${String(e?.message || e).slice(0, 120)})`;
  }
  return null;
}

/** The GitHub read of each step of reviewBackSteps, on Objective `issue`'s PR `prNumber`. `ciChecks`: the ci_checks setting; with no required check known, every check on the head counts. */
export const reviewBackIO = (repo, { issue, prNumber, local, ciChecks }, opts) => async (s) => {
  switch (s.read) {
    case "drafted": return draftedOf(await listTimeline(repo, prNumber, opts), { local });
    case "pr": return getPrSettled(repo, prNumber, opts);
    case "edited": return (await graphql("query($owner: String!, $name: String!, $n: Int!) { repository(owner: $owner, name: $name) { issue(number: $n) { lastEditedAt } } }", { owner: repo.owner, name: repo.name, n: issue }, opts)).repository.issue.lastEditedAt;
    case "threads": return reviewThreads(repo, prNumber, issue, opts, { unlisted: true });
    case "checks": {
      const names = ciChecks.length ? ciChecks : await requiredChecks(repo, opts);
      const runs = [...(await checkRuns(repo, s.sha, opts)), ...statusChecks({ statuses: await commitStatuses(repo, s.sha, opts) })];
      return evaluateChecks(names.length ? names : runs.map((r) => r.name), runs);
    }
    default: throw new Error(`no such step: ${JSON.stringify(s)}`);
  }
};

/**
 * Put Objective `issue` back in review after a person's stop (reviewBackSteps), under its lease: its PR ready, the review
 * label on (the review's cue on every route) and a `waiting` record whose wait is over, from which reconcile starts the
 * review. The record comes last: a step that fails leaves the stop's records, and the next pass does all of it again.
 */
export async function backToReview(repo, issue, prNumber, opts) {
  await markReady(repo, await getPr(repo, prNumber, opts), opts);
  // Removed, then added: a label an earlier try left on fires no event.
  await removeLabel(repo, prNumber, REVIEW_LABEL, opts).catch(() => {});
  await addLabels(repo, prNumber, [REVIEW_LABEL], opts);
  await writeExit(repo, issue, { kind: "waiting", stage: "review", pr: prNumber, event: "resume", until: new Date(githubNow()).toISOString(), reason: "resumed after a person's stop: its review goes on" }, opts);
  return true;
}

/** Run `follow`, what a pass does once its merge call merged the PR: an error it throws carries `merged`, so no caller takes it for the merge's (review.mjs mergeLeft). */
export async function afterMerge(follow) {
  try {
    return await follow();
  } catch (e) {
    throw Object.assign(e, { merged: true });
  }
}

/**
 * Close a finished Objective's issue: `{write: "close"}`, then, when GitHub refuses it, `{read: "issue"}`, the issue as
 * it stands. GitHub closes the issue itself a moment after a merge that names it, and refuses an update that meets that
 * close (#1592). Returns "closed", or "stood" when it was refused and the issue is closed. A refusal that leaves it open
 * is thrown, as is a failure for now (transientError): the next pass closes it.
 */
export function* closeSteps() {
  try {
    yield { write: "close" };
    return "closed";
  } catch (e) {
    if (transientError(e) || (yield { read: "issue" }).state !== "closed") throw e;
    return "stood";
  }
}

/**
 * Book the merge that closed Objective `issue`'s issue (reconcile.mjs closingBook): the newest PR of its branch, when it
 * merged, has its claim booked on the plan ledger (handoff.mjs bookLedger), which a booking written before leaves as it
 * is. The Done pass's (dispatch.mjs doneSteps). Returns the booking, or null when there was none to make. When the
 * records cannot be read it throws an error marked `retry`, which the Done pass waits on as it does a passing failure
 * (inside FINISH_RETRY_MS), rather than finish with the claim unbooked.
 */
export async function bookClosingMerge(repo, issue, opts) {
  const [newest] = ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${issue}`)}&sort=created&direction=desc&per_page=20`, opts));
  if (!newest?.merged_at) return null;
  const comments = await listComments(repo, issue, opts);
  const exits = exitsOf(comments, issue);
  const ledger = ledgerOf(comments, issue);
  if (exits.unread || ledger?.unread) throw Object.assign(new Error(`#${issue}'s records could not be read, so PR #${newest.number}'s claim is not booked yet`), { retry: true });
  const b = closingBook(ledger, exits.records, newest.number);
  if (b) await bookLedger(repo, issue, b.pr, b.claim, opts);
  return b;
}

/**
 * The sibling the merge order held Objective `issue`'s PR for until this pass let it go, from Pendulum's own overlap
 * note in the issue's comments as the pass read them (`facts.read.comments`, before its gate rewrote the note):
 * `{issue, pr}`, or null. What an update waited on (updates.mjs); it decides nothing.
 */
const waitedFor = (facts, issue) => orderWaitOn(facts.read?.comments ?? null, issue, facts.pr?.head ?? null);

/**
 * The merge order before a branch update (`kind` "merge": a sibling ahead that conflicts holds it, and where the default
 * branch requires up-to-date branches with no merge queue, any sibling ahead: its turn) or a send-back's rebase ("rebase":
 * a sibling that conflicts), on every route by the steps the merge pass takes (overlap.mjs orderGate), when
 * Pendulum merges (`facts.autoMerge`). Null: nothing holds it. Else what act answers: a wait naming the hold, or a retry when a read failed (the next pass decides).
 * Every update-branch Pendulum makes asks it first: act's own, and a base wait's resume (base-wait.mjs resumeBaseWait).
 */
export async function ordered(repo, issue, facts, ctx, kind, opts) {
  const head = ctx.prData?.head?.sha ?? facts.pr.head ?? null;
  // Without auto_merge a person merges, in the order they choose: nothing Pendulum does waits on a sibling's merge.
  if (!head || !facts.autoMerge) return null;
  // The merge pass just read the order for this head and found nothing ahead (session.mjs mergeSteps `ordered`); its note
  // says Pendulum is merging it.
  if (kind === "merge" && facts.merge?.report?.ordered === true) return null;
  try {
    const queue = ctx.merge?.queue ?? facts.queue;
    const strict = kind === "merge" && !queue ? (ctx.merge?.strict === undefined ? await strictUpToDate(repo, opts) : ctx.merge.strict) : false;
    const held = await orderGate(repo, { issue, prNumber: facts.pr.number, head, turns: strict === true, objectiveLabel: ctx.merge?.objectiveLabel ?? "pendulum:objective", kind, trials: ctx.merge?.trials, memo: ctx.merge?.memo, tends: ctx.merge?.tends, labels: facts.labels }, opts, { log });
    if (!held) return null;
    log(`  #${issue}: PR #${facts.pr.number}: ${orderWaitReason(held, kind)}`);
    return { action: "wait", held, why: orderWaitReason(held, kind) };
  } catch (e) {
    log(`  #${issue}: the merge order could not be read (${String(e?.message || e).slice(0, 120)}); the next pass decides`);
    return { action: "wait", retry: "merge order" };
  }
}

/**
 * A stage's end, once its exit record is written: the facts read again, together (one moment: moment.mjs), reconciled,
 * their state drawn, and the next action done under the lease the stage still holds (a review that passed merges because
 * reconcile says merge; a merged part's next part is queued; a Block is written). A merge is asked for while the state is
 * drawn: its call reads for itself all it decides on (session.mjs mergeReadyOne). Returns act's answer with the facts and
 * the decision; the state the action left is drawn last.
 */
export async function endStage(repo, issue, ctx, opts, { read = {} } = {}) {
  const who = self();
  const facts = await sameMoment(async () => {
    // Who can push is known first: what each read trusts of its authors rests on it.
    const writersKnown = await primeWriters(repo, opts);
    askAhead([() => getIssue(repo, issue, opts), () => listComments(repo, issue, { ...opts, fresh: true }), () => findPr(repo, `pendulum/${issue}`, opts), () => listTimeline(repo, issue, opts)]);
    return readFacts(repo, issue, opts, { writersKnown, ...read, holder: who.holder });
  });
  const decision = reconcile(facts);
  const unsaid = (e) => log(`state: ${String(e?.message || e).slice(0, 120)}`);
  const drawn = project(repo, issue, decision.state, opts, { labels: facts.labels, note: log }).catch(unsaid);
  if (decision.action !== "merge") await drawn;
  const done = await act(repo, issue, facts, decision, { ...ctx, drawn, merge: { ...ctx.merge, expects: facts.pr?.head ?? null } }, opts);
  if (STATES.includes(done.state) && done.state !== decision.state) await project(repo, issue, done.state, opts, { note: log }).catch(unsaid);
  return { ...done, facts, decision };
}
