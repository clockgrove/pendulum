// A person's stop of one Objective (docs/USAGE.md, "An Objective's lifecycle"): `pendulum:draft` applied, its issue
// closed, or its Objective label removed on an older workflow. A restart (`pendulum:restart`) stops a running stage
// before the dispatcher discards what the earlier run left (restartObjective). No tick, loop or relaunch picks a stopped Objective; this
// module is the rest of it: the cause read from the issue, the running stage's own stop (its watch on its issue, the
// abort every harness pass of the stage listens to, its claim on the exit), and the tidy that leaves the Objective
// stopped (its PR a draft without the review label, its state label off, its card back in Queued).
// An open issue that blocks a started Objective (a GitHub issue dependency) stops its stage the same way (stopCause
// "blocked", #1467), with no label of a person's: it goes on by itself once every blocker has closed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exitsOf, exitsRetire, lastAskedAt, lastBlockAt, project as draw } from "./reconcile.mjs";
import { blockedByRelations, collaboratorPermission, permissionRefused, dequeuePr, findPr, findProject, getIssue, getPr, labeledAtIn, listComments, listTimeline, mergeQueueEntry, removeLabel, rest, setDraft, transientError, upsertComment } from "./github.mjs";
import { DRAFT_LABEL, activationEvents, latestDraftEvent } from "./activation.mjs";
import { log } from "./inputs.mjs";
import { MEMORY_LIMIT, MEMORY_NOTE } from "./stage-memory.mjs";
import { PAUSE_SIGNAL, STAGE_MEMORY } from "./proc.mjs";
import { drive } from "./steps.mjs";
import { REVIEW_LABEL, droppedRef, issueRepo, openBlockersOf, isPendulumApp, isPendulumAppBot, isSelf, knownWriter, learnPendulumApp, marker, ownRecord, pendulumAppBotKnown, pendulumAppId, pinnedMaintainer, restartedAt, trustedAuthor } from "./logic.mjs";

export { DRAFT_LABEL };

/** How often a running stage reads its issue for a stop. */
export const STOP_POLL_MS = 60_000;
/** How long a stopping stage waits for its harness passes to end (proc.mjs exec kills a stopped one within 15 s). */
export const STOP_SETTLE_MS = 30_000;
/**
 * The longest a stopping stage takes before it exits anyway: past it, what is left of its end is written at once,
 * synchronously (the usage, each pass still running a run of unknown cost; the spend line as the stop signal writes it),
 * and the process exits.
 */
export const STOP_EXIT_MS = 120_000;
/** How long a stopped stage gives its GitHub tidy (applyStop), its usage already written: the dispatcher finishes the rest. */
export const STOP_TIDY_MS = 45_000;
/**
 * How long after its stop a stopped Objective may still carry the Running label before the dispatcher tidies it (its
 * stage died, or never saw the stop): past what a live stage's own stop takes (a poll, the settle, the exit).
 */
export const STOP_GRACE_MS = 10 * 60_000;

/** The label a person applies to restart an Objective from its issue's current text, in any state. */
export const RESTART_LABEL = "pendulum:restart";
/** Its colour and description, as setup makes it and `pendulum restart` makes it where the repository lacks it. */
export const RESTART_LABEL_SPEC = Object.freeze({ color: "5319E7", description: "Restart this Objective from the issue's current text (any state)" });
const names = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));

/**
 * Who may give a label's go (the Objective label re-applied, a draft started, `pendulum:restart`), since GitHub lets anyone
 * with triage access, and any App installed with issue write, apply labels: a person (a `User`, never a Bot or an App)
 * on the repository's writer list (github.mjs primeWriters, read once per process), a maintainer the workflow pins by
 * id, else one whose permission GitHub reads as write or more. Returns the check of an event's `actor`: true, false, or
 * "unread" when that permission read failed for now (no answer: the caller decides at its next tick). With `refusals`
 * (a person's command: resume, stop, restart, accept-merge), GitHub refusing the token that read (github.mjs
 * permissionRefused) rejects with its error instead, which no second try fixes (#1492). Each login's permission is read
 * at most once per check made here.
 */
export function labelTrust(repo, opts, { refusals = false } = {}) {
  const reads = new Map();
  return async (actor) => {
    const known = labelVouches(actor);
    if (known !== null) return known;
    const key = actor.login.toLowerCase();
    if (!reads.has(key))
      reads.set(
        key,
        collaboratorPermission(repo, actor.login, opts).then(
          (p) => labelVouches(actor, p),
          (e) => {
            if (refusals && permissionRefused(e)) throw e;
            return "unread";
          },
        ),
      );
    return reads.get(key);
  };
}

/**
 * Whether a label's go by `actor` counts (labelTrust's decision): never an App's or a Bot's; a person on the writer list
 * or a maintainer pinned by id, always; anyone else by GitHub's `permission` for them (write or more), or null while
 * that permission is unread (undefined: only that read can tell).
 */
export function labelVouches(actor, permission = undefined) {
  if (!actor?.login || actor.type !== "User") return false;
  if (knownWriter(actor.login) === true || pinnedMaintainer(actor)) return true;
  return permission === undefined ? null : ["admin", "maintain", "write"].includes(permission);
}

/**
 * The latest change of `label` on a timeline (`events`, an issue's or a PR's): its `labeled` or `unlabeled` event, or
 * null when it has none.
 */
export const lastLabelChange = (events, label) => (events || []).filter((e) => (e?.event === "labeled" || e?.event === "unlabeled") && e.label?.name === label).at(-1) ?? null;

/**
 * Whether a timeline event (a label change) is Pendulum's own: by its own login, or through its App on any route, which
 * GitHub's `performed_via_github_app` shows by the App's id (PENDULUM_APP_ID) or its bot login, once learned, shows.
 */
export const pendulumEvent = (e) => !!e?.actor && (isSelf({ user: e.actor }) || isPendulumApp({ user: e.actor, performed_via_github_app: e.performed_via_github_app }) || isPendulumAppBot({ user: e.actor }));

/**
 * Whether the review stage may run on PR timeline `events` (#1376): the review label's latest change is Pendulum's own or a
 * writer's application (`trusted`, labelTrust), else true when it has none. GitHub lets anyone with triage access apply
 * labels, and a review on a stranger's cue would run past a Question or a Block no writer answered. GitHub names no App
 * on a label's event, so a process writing as a person knows Pendulum's App there by its bot login, which a comment
 * through the App of that id shows (learnPendulumApp): `comments` reads the Objective's, asked only for a Bot's label
 * before that login is known (#1683). Returns true, false, or "unread" when those or that actor's permission could not
 * be read.
 */
export async function reviewCueTrusted(events, trusted, comments = async () => []) {
  const e = lastLabelChange(events, REVIEW_LABEL);
  if (!e || e.event !== "labeled" || pendulumEvent(e)) return true;
  if (e.actor?.type === "Bot" && pendulumAppId() !== null && !pendulumAppBotKnown()) {
    try {
      learnPendulumApp(await comments());
    } catch {
      return "unread";
    }
    if (pendulumEvent(e)) return true;
  }
  return e.actor ? trusted(e.actor) : false;
}

/** The marker of Pendulum's note that an activation on issue `n` was refused. */
export const refusedMarker = (n, { id, at }) =>
  marker(n, "relabel-refused", Number.isSafeInteger(id) && id > 0 ? `id-${id}` : String(at || "").replace(/[^0-9TZ]/g, ""));

/**
 * `trusted` (labelTrust) on the issue's timeline `events`: a go Pendulum's note there already refused (refusedMarker) is
 * refused again with no read, so a refusal holds for good and costs nothing at later ticks.
 */
export function goTrust(events, n, trusted) {
  return async (actor, e) => (e && goNoted(events, n, { at: e.created_at, id: e.id }) ? false : trusted(actor, e));
}

/** Whether Pendulum's own note (`mine`) on issue `n`'s timeline `events` already refused `activation` (refusedMarker). */
export function goNoted(events, n, activation, mine = ownRecord) {
  const noted = refusedMarker(n, activation);
  return (events || []).some((e) => e && (!e.event || e.event === "commented") && e.body?.startsWith(noted) && mine({ ...e, user: e.user ?? e.actor }));
}

export const DRAFT_REMOVAL_UNREAD = "Draft removal is not yet visible on the Objective's timeline";
export const DRAFT_ACTIVATION_REFUSED = "the Objective's Draft activation was not authorized";

/**
 * The Draft-specific activation fence for paths that resume a stage, review or merge it without a normal queued pick.
 * Old Objectives with no Draft event continue under their existing admission rules.
 */
export async function draftActivationHold(events, n, label, trusted) {
  if (!events) return "the Objective's activation timeline could not be read";
  const draft = latestDraftEvent(events);
  if (!draft) return null;
  if (draft.event === "labeled") return DRAFT_REMOVAL_UNREAD;
  const activation = activationEvents(events, label, { assumeObjective: true }).at(-1);
  if (!activation || Date.parse(activation.created_at) < Date.parse(draft.created_at)) return "the Objective has no activation after Draft";
  const restart = restartedAt(events.filter((e) => e?.event === "commented").map((e) => ({ ...e, user: e.user ?? e.actor })));
  // Restart records carry the label's second. A tie does not establish that the restart came after this activation.
  if (Date.parse(restart) > Date.parse(activation.created_at)) return null;
  const ok = await goTrust(events, n, trusted)(activation.actor ?? null, activation);
  if (ok === true) return null;
  return ok === "unread" ? "the Objective's Draft activation permission could not be checked" : DRAFT_ACTIVATION_REFUSED;
}

export async function readDraftActivationHold(repo, n, label, opts, events = undefined) {
  if (events === undefined) events = await listTimeline(repo, n, opts).catch(() => null);
  return draftActivationHold(events, n, label, labelTrust(repo, opts));
}

/**
 * When a counter starts over on issue `n`'s timeline (`events`): the latest of its Objective `label`'s or a person's
 * `states` label's application (pendulum:restart) and its last Block (`blockedAt`: the Block's exit record,
 * reconcile.mjs lastBlockAt; never a state label of Pendulum's own), or a later Draft removal by an actor `trusted`
 * (labelTrust: a writer; goTrust refuses a go Pendulum's note refused) says can. Throws when that actor's permission
 * could not be checked ("unread").
 */
export async function recoveryEpoch(events, n, label, trusted, { states = [], blockedAt = null } = {}) {
  const legacy = [labeledAtIn(events, [label, ...states]), blockedAt].filter((x) => Number.isFinite(Date.parse(x))).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  const go = goTrust(events, n, trusted);
  for (const e of activationEvents(events, label, { assumeObjective: true }).reverse()) {
    if (legacy && Date.parse(e.created_at) <= Date.parse(legacy)) break;
    if (e.label.name !== DRAFT_LABEL) continue;
    const ok = await go(e.actor ?? null, e);
    if (ok === true) return e.created_at;
    if (ok === "unread") throw new Error("the Objective's Draft activation permission could not be checked");
  }
  return legacy;
}

/**
 * recoveryEpoch on issue `n` of `repo`, its timeline read unless given (`events`), its actors' write access read
 * (labelTrust). With `blocked`, its last Block counts too, and with `asked` its last Question its PR asks (reconcile.mjs
 * lastAskedAt: only a person's answer and ready mark take it on, as only a person's resume takes a Block on), both read
 * from its exit records (its `comments`, read unless given).
 */
export async function readRecoveryEpoch(repo, n, label, opts, { states = [], events = undefined, blocked = false, asked = false, comments = undefined } = {}) {
  const [timeline, records] = await Promise.all([events === undefined ? listTimeline(repo, n, opts) : events, blocked || asked ? (comments ?? listComments(repo, n, opts)) : null]);
  const exits = blocked || asked ? (exitsOf(records, n).records ?? []) : [];
  const at = [blocked ? lastBlockAt(exits) : null, asked ? lastAskedAt(exits) : null].filter((x) => Number.isFinite(Date.parse(x))).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  return recoveryEpoch(timeline, n, label, labelTrust(repo, opts), { states, blockedAt: at });
}

/**
 * When a person last reopened the issue, on its timeline `events`: `{at}` (ISO, null for none) for the newest
 * `reopened` event when `trusted` (labelTrust) holds for its actor, `{at: null, unread: true}` when that actor could
 * not be checked. Anyone else's reopening changes nothing.
 */
export async function reopenedIn(events, trusted) {
  const e = (events || []).findLast((x) => x?.event === "reopened");
  if (!e) return { at: null, unread: false };
  const ok = await trusted(e.actor ?? null, e);
  return ok === true ? { at: e.created_at, unread: false } : { at: null, unread: ok === "unread" };
}

/**
 * Whether a person removed Draft or applied the Objective `label` at or after `since` (ISO: when the Objective's newest
 * exit record was written, its Block, Question or delivery; reconcile.mjs exitsOf), on the issue's timeline `events`:
 * the go that puts it back to its work stage. Every pass reads this one rule (reconcile.mjs readFacts), so a ready mark
 * beside such a go starts no review. A go counts only when `trusted` (labelTrust) holds for its actor; anyone else's
 * changes nothing. Only the newest go decides, as for a pick (dispatch.mjs): taking the label off is a stop, so an
 * earlier go by a writer does not outlive anyone's later remove and re-apply. Returns `{requeued, at, unread, refused}`
 * (`at`: the activation that counted): `unread` when Draft removal or the actor could not be verified, and
 * `refused`, when neither, the activation that did not count (`[{at, id, actor, draft}]`).
 */
export async function requeuedIn(events, label, trusted, since) {
  const out = { requeued: false, unread: false, refused: [] };
  if (latestDraftEvent(events)?.event === "labeled") return { ...out, unread: true };
  const e = activationEvents(events, label, { assumeObjective: true }).at(-1);
  // GitHub's times have one-second precision: a go in the record's own second counts as after it.
  if (!since || !e || !(Date.parse(e.created_at) >= Date.parse(since))) return out;
  const ok = await trusted(e.actor ?? null, e);
  if (ok === true) return { ...out, requeued: true, at: e.created_at };
  if (ok === "unread") return { ...out, unread: true };
  return { ...out, refused: [{ at: e.created_at, id: e.id, actor: e.actor ?? null, draft: e.event === "unlabeled" }] };
}

/** Whether the issue is a draft (DRAFT_LABEL on it). */
export const isDraft = (issue) => names(issue).includes(DRAFT_LABEL);

/** The open issues that block `issue`, among the Blocked-by relations read onto it (`blockedBy`: withBlockers), each named as logic.mjs blockerName names it. */
export const blockersOn = (issue) => openBlockersOf(issue ?? {}, issueRepo(issue)).names;

/**
 * `issue` as read, with its Blocked-by relations on it (`blockedBy`: github.mjs blockedByRelations) where GitHub's
 * summary counts any (`issue_dependencies_summary`): what stopCause reads a hold from (#1467). Relations that cannot be
 * read leave the issue as it is: no hold is read from them, and the next read decides.
 */
export async function withBlockers(repo, issue, opts, read = blockedByRelations) {
  if (!issue || issue.blockedBy || !(issue.issue_dependencies_summary?.total_blocked_by > 0)) return issue;
  const blockedBy = await read(repo, issue.number, opts).catch(() => null);
  return blockedBy ? { ...issue, blockedBy } : issue;
}

/** Whether GitHub's summary counts a blocker on `issue` missing from the relations withBlockers read: unknown, never none. */
export const blockersUnread = (issue) => openBlockersOf(issue ?? {}).unseen > 0;

/**
 * Whether the issue's Objective may run, and if not why: the one answer the dispatcher, the launcher, the worker, the
 * review job, the merge pass and the local loop each read. "closed", "draft" (DRAFT_LABEL on it, whatever else is),
 * "unlabeled" (its Objective label is off), "restart" (a restart is asked for: its running stage stops first, and
 * nothing starts until the dispatcher has restarted it), "blocked" (an issue that blocks it is open, among the
 * relations read onto it: withBlockers; it goes on by itself once every one has closed), or null: it may run.
 * `ahead`: the blocker a work stage built ahead runs on (ahead.mjs builtOnName), which stops that stage no more than a
 * closed one; only that stage gives it, so the review job and the merge pass still stop on it.
 */
export function stopCause(issue, label, { ahead = null } = {}) {
  if (!issue) return null;
  if (issue.state && issue.state !== "open") return "closed";
  if (isDraft(issue)) return "draft";
  if (!names(issue).includes(label)) return "unlabeled";
  // `restarted`: a restart recorded after the reader's stage began (objectiveReader), its label already gone.
  if (names(issue).includes(RESTART_LABEL) || issue.restarted === true) return "restart";
  if (blockersOn(issue).some((b) => b !== ahead)) return "blocked";
  return null;
}

/**
 * A stage's read of its issue for its watch and its last checks (stop.mjs watchObjective, confirmRunning): the issue
 * (`read`), marked `restarted` once its comments (`list`, read again only when the issue's comment count changed) hold a
 * restart record other than, and newer than, the newest one at the stage's first read (`prime()`, called as the stage
 * starts), so a stage that missed the restart's label still learns of it. Records are compared with each other only,
 * never with this machine's clock, which may be behind GitHub's. `blockers`: puts the issue's Blocked-by relations on
 * it (withBlockers), so a blocker added while the stage runs stops it.
 */
export function objectiveReader({ read, list, blockers = (issue) => issue }) {
  let count = null;
  let base;
  let restarted = false;
  const reader = async () => {
    const issue = await blockers(await read());
    if (!restarted && issue && issue.comments !== count) {
      const at = restartedAt(await list());
      count = issue.comments;
      if (base === undefined) base = at;
      else restarted = !!at && at !== base && (!base || Date.parse(at) > Date.parse(base));
    }
    return restarted ? { ...issue, restarted: true } : issue;
  };
  /** The stage's first read: the restart records already there are no restart of this stage. A failed read waits for the next. */
  reader.prime = () => reader().catch(() => null);
  return reader;
}

/** The cause of a stop that is the stage's own loop's pause, for the machine's memory (local.mjs pauseNewest); no stopCause reads it. */
export const MEMORY_PAUSE = "memory";

/**
 * The stage record distinguishes a pause for machine pressure from a stop at the stage's limit.
 * Both use PAUSE_SIGNAL so every running pass ends through the same stop path.
 */
export function onPause(file, onStop) {
  const record = () => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return {}; // No local host, or a pause with no measure to say.
    }
  };
  const { scopeBytes = 0, stageTmp = "" } = record();
  Object.assign(STAGE_MEMORY, { bytes: scopeBytes, note: join(stageTmp, MEMORY_NOTE) });
  process.on(PAUSE_SIGNAL, () => {
    if (STOP.cause) return; // Its reason is already being written.
    const { paused, memoryLimit } = record();
    STOP.pause = paused ?? null;
    STOP.limit = memoryLimit ?? null;
    onStop(STOP.limit ? MEMORY_LIMIT : MEMORY_PAUSE);
  });
}
/** The pause this stage stops for (`{why, beside}`), or null: such a stage ends `paused`, its Objective left as it stands for its loop to resume. */
export const stagePause = () => (STOP.cause === MEMORY_PAUSE ? (STOP.pause ?? { why: stopText(MEMORY_PAUSE), beside: [] }) : null);

/** The normal stop and its time-bound fallback must write the same exit. */
export const stopExit = (cause = STOP.cause) => cause === MEMORY_PAUSE ? "paused" : cause === MEMORY_LIMIT ? MEMORY_LIMIT : "stopped";

/** The stop's cause in words, for logs, the progress comment and the stage's exit reason (its exit is `stopped`). */
export const stopText = (cause, label = "pendulum:objective", blockers = STOP.blockers) =>
  cause === "closed" ? "the issue was closed" : cause === "restart" ? `\`${RESTART_LABEL}\` was applied` : cause === "draft" ? `\`${DRAFT_LABEL}\` was applied` : cause === "blocked" ? heldText(blockers) : cause === MEMORY_LIMIT ? STOP.limit : cause === MEMORY_PAUSE ? STOP.pause?.why || "this machine's memory was full" : `\`${label}\` was removed`;

/** A hold's reason, on the stopped stage's card and its exit record: the open blockers by name (`blockers`), and that it goes on by itself. */
export const heldText = (blockers) => `blocked by ${blockers?.length ? blockers.join(", ") : "an open issue"}: it goes on from its branch and PR once every Blocked-by dependency has closed`;

/**
 * A stage's read of stopCause on its issue: the same answer, and for "blocked" the blockers' names kept for the
 * stage's stop (stopText).
 */
export function stageCause(issue, label) {
  const cause = stopCause(issue, label, { ahead: STOP.ahead });
  if (cause === "blocked") stageHeldBy(blockersOn(issue).filter((b) => b !== STOP.ahead));
  return cause;
}
/** The blocker this process's work stage is built ahead on (ahead.mjs builtOnName), or null: stageCause's `ahead`. */
export const stageBuiltOn = (name) => void (STOP.ahead = name ?? null);
/** The blockers a stage's stop names (stopText), when another read than its own found them (the merge pass's). */
export const stageHeldBy = (blockers) => void (STOP.blockers = blockers ?? []);

// This process's stage: whether a stop was asked for (its cause), the abort its harness passes listen to, who ends it
// (`exit`), and whether its own exit is under way (`committed`: an exit being applied, or a merge), which a later stop
// never overrides.
const STOP = { cause: null, ctl: new AbortController(), exit: false, committed: false, blockers: [], ahead: null, pause: null, limit: null };

/** The signal every harness pass of this stage is stopped by (harness.mjs runOnce). */
export const stageStopSignal = () => STOP.ctl.signal;
/** The cause of this stage's stop, or null while it runs on. */
export const stageStopped = () => STOP.cause;
/** Whether the stage is stopping: a stop was asked for and no exit of its own was under way before it. */
export const stopping = () => !!STOP.cause && !STOP.committed;

/**
 * The stage commits to its own exit (applying it, or merging): true from then on, and a stop that comes later ends
 * nothing (session.mjs stopStage; a state label it put back is the dispatcher's to tidy). False when a stop came first:
 * the caller parks, and the stop writes the end.
 */
export function commitExit() {
  if (STOP.committed) return true;
  if (STOP.cause) return false;
  STOP.committed = true;
  return true;
}
/** Whether the stage committed to its own exit. */
export const exitCommitted = () => STOP.committed;

/**
 * The stage goes on past an exit it committed to and did not end on (review.mjs's next answer round, #911): the commit
 * is taken back, so a stop fences its work again. Returns the cause of a stop that came meanwhile, which ended nothing
 * (session.mjs stopStage), for the stage to stop on now; null for none.
 */
export function reopenExit() {
  STOP.committed = false;
  return STOP.cause;
}

/** Ask this stage to stop: every running harness pass is ended and none starts after. False when it was asked already. */
export function requestStageStop(cause) {
  if (STOP.cause) return false;
  STOP.cause = cause || "unlabeled";
  STOP.ctl.abort();
  return true;
}

/**
 * The stage's end is one writer's: the first to claim it (its own finish, or its stop) writes the exit; the other
 * waits for the process to end. True for the first claim only.
 */
export function claimExit() {
  if (STOP.exit) return false;
  STOP.exit = true;
  return true;
}

/** Never settles: what a stage's main flow waits on once its stop (or its own end) owns the exit. */
export const parked = () => new Promise(() => {});

/**
 * Resolves at once while the stage runs on; parks it once it is stopping, so it makes no change after the stop. Every
 * step that writes to GitHub or starts a command on the stage's behalf waits on it: a harness pass (harness.mjs
 * runOnce), a repository command (checkout.mjs sh), a push (outbox.mjs), the PR's text (handoff.mjs publishPr), the
 * answers (answers.mjs postAnswers) and every exit.
 */
export const holdIfStopped = () => (stopping() ? parked() : Promise.resolve());

/**
 * Before the stage's last changes (its exit, its merge): its issue read once more, since the watch reads it only once
 * a minute. A stopped Objective asks for the stop (`onStop`) and parks the caller; a read that fails goes on.
 */
export async function confirmRunning({ read, label, onStop, commit = false }) {
  await holdIfStopped();
  // Committed to its exit already: no answer would change what follows, so none is read.
  if (STOP.committed) return true;
  const cause = stageCause(await read().catch(() => null), label);
  // `commit`: the caller's exit begins now (commitExit), with no await between the read and the commit, so a stop after
  // the read ends nothing (the dispatcher's stopped pass tidies what the exit leaves) and one before it parks the caller.
  if (!cause || STOP.committed) return commit && !commitExit() ? parked() : true;
  onStop(cause);
  return parked();
}

/** Tests only: a fresh stage state. */
export function resetStageStop() {
  STOP.cause = null;
  STOP.ctl = new AbortController();
  STOP.exit = false;
  STOP.committed = false;
  STOP.blockers = [];
  STOP.ahead = null;
  STOP.pause = null;
  STOP.limit = null;
  STAGE_MEMORY.bytes = 0;
}

/**
 * Read the issue (`read`) every `everyMs`; on the first read that shows the Objective stopped (stopCause), stop
 * watching and call `onStop(cause)` once. A failed read is no answer: the next one decides. The timer never keeps the
 * process alive. Returns {stop()} to end the watch.
 */
export function watchObjective({ read, label, everyMs = STOP_POLL_MS, onStop }) {
  let done = false;
  let busy = false;
  const timer = setInterval(async () => {
    if (done || busy) return;
    busy = true;
    let cause = null;
    try {
      cause = stageCause(await read(), label);
    } catch {
      // unread: the next poll reads it again
    } finally {
      busy = false;
    }
    if (!cause || done) return;
    done = true;
    clearInterval(timer);
    onStop(cause);
  }, everyMs);
  timer.unref?.();
  return {
    stop: () => {
      done = true;
      clearInterval(timer);
    },
  };
}

/**
 * Leave the issue's Objective stopped: its open PR (`pr`, or the pendulum/<issue> branch's, found here when undefined) out
 * of the merge queue and a draft without the review label, so nothing merges it and no review starts; and, unless the issue is closed (the
 * dispatcher's Done pass moves a closed one), no state label and its card in Queued, so removing Draft starts it
 * again. Each step is tried whatever the one before did; returns the failures' messages (none: []). Its reads and writes
 * are stopSteps', made on GitHub (stopIO).
 */
export async function applyStop(repo, issue, { pr = undefined, closed = false, project = undefined } = {}, opts) {
  return drive(stopSteps(issue, { pr, closed, project }), stopIO(repo, opts));
}

/**
 * applyStop's reads and writes as steps (steps.mjs, answered by stopIO): `{read: "pr"}` (only when `pr` is undefined),
 * per PR `{read: "queue"}`, `{read: "pull"}` (its node id, only when queued and not given), `{write: "dequeue"}`,
 * `{write: "draft"}`, `{write: "unlabel"}` (the review label); when `closed`, `{write: "drop-kept"}` (the heads its takes
 * kept, dropDropped); unless `closed`, `{write: "state"}`, `{read: "project"}` (only when `project` is undefined) and
 * `{write: "card"}`. A refusal thrown in fails that step alone, logged and
 * returned.
 */
export function* stopSteps(issue, { pr = undefined, closed = false, project = undefined } = {}) {
  const failed = [];
  const why = (e) => String(e?.message || e).slice(0, 120);
  function* step(what, inner) {
    try {
      yield* inner;
    } catch (e) {
      failed.push(`${what}: ${why(e)}`);
    }
  }
  if (pr === undefined) {
    try {
      pr = yield { read: "pr", issue };
    } catch (e) {
      failed.push(`PR: ${why(e)}`);
      pr = null;
    }
  }
  if (pr?.number) {
    // Out of the merge queue first, where it waits (a draft cannot merge, and the queue never takes it back by itself).
    yield* step(`PR #${pr.number} out of the merge queue`, (function* () {
      if (!(yield { read: "queue", pr: pr.number })) return;
      yield { write: "dequeue", id: pr.node_id ?? (yield { read: "pull", pr: pr.number }).node_id };
    })());
    yield* step(`PR #${pr.number} to draft`, (function* () {
      yield { write: "draft", pr: pr.number };
    })());
    yield* step(`PR #${pr.number}'s ${REVIEW_LABEL} label`, (function* () {
      yield { write: "unlabel", number: pr.number, label: REVIEW_LABEL };
    })());
  }
  // The heads a closed Objective's takes kept (droppedRef) go with it.
  if (closed) {
    yield* step("kept heads", (function* () {
      yield { write: "drop-kept", issue };
    })());
  }
  if (!closed) {
    yield* step("state label", (function* () {
      yield { write: "state", number: issue };
    })());
    if (project === undefined) {
      try {
        project = yield { read: "project" };
      } catch {
        project = null;
      }
    }
    yield* step("card", (function* () {
      yield { write: "card", project, number: issue };
    })());
  }
  for (const f of failed) log(`#${issue} stop: ${f}`);
  return failed;
}

/**
 * Delete the heads a take of a person's push kept for Objective `issue` on GitHub (logic.mjs droppedRef, outbox.mjs
 * box.push, #1348), with `opts`' token: once the Objective closes or restarts, or its part merged, they are no stage's.
 */
export async function dropDropped(repo, issue, opts) {
  const prefix = droppedRef(`pendulum/${issue}`, "");
  const list = (await rest(`repos/${repo.full}/git/matching-refs/${prefix.slice("refs/".length)}`, { ...opts, paginate: true })) || [];
  for (const r of list.filter((x) => String(x.ref).startsWith(prefix))) {
    try {
      await rest(`repos/${repo.full}/git/${r.ref}`, { ...opts, method: "DELETE" });
    } catch (e) {
      if (![404, 422].includes(e.status)) throw e;
    }
  }
}

/** The GitHub call of each step of stopSteps and restartSteps on `repo`. */
export function stopIO(repo, opts) {
  const branch = (n) => encodeURIComponent(`pendulum/${n}`).replace(/%2F/g, "/");
  return (s) => {
    switch (s.read ?? s.write) {
      case "issue": return getIssue(repo, s.number, opts);
      case "comments": return listComments(repo, s.number, opts);
      case "pr": return findPr(repo, `pendulum/${s.issue}`, opts);
      case "head": return rest(`repos/${repo.full}/git/ref/heads/${branch(s.issue)}`, opts);
      case "queue": return mergeQueueEntry(repo, s.pr, opts);
      case "pull": return getPr(repo, s.pr, opts);
      case "project": return findProject(repo, opts);
      case "comment": return upsertComment(repo, s.number, s.key, s.body, { ...opts, person: true });
      case "dequeue": return dequeuePr(repo, s.id, opts);
      case "draft": return setDraft(repo, s.pr, true, opts);
      case "unlabel": return removeLabel(repo, s.number, s.label, opts);
      case "delete-branch": return rest(`repos/${repo.full}/git/refs/heads/${branch(s.issue)}`, { ...opts, method: "DELETE" });
      case "drop-kept": return dropDropped(repo, s.issue, opts);
      case "edit": return rest(`repos/${repo.full}/issues/comments/${s.id}`, { ...opts, method: "PATCH", body: { body: s.body } });
      case "close": return rest(`repos/${repo.full}/pulls/${s.pr}`, { ...opts, method: "PATCH", body: { state: "closed" } });
      case "state": return draw(repo, s.number, "Queued", opts);
      // Drawn with the label (reconcile.mjs project).
      case "card": return null;
      default: throw new Error(`no such step: ${JSON.stringify(s)}`);
    }
  };
}

/**
 * The stopped stage's records for its usage: each harness pass this stage ran (harness.mjs stagePasses) and `open`, the
 * passes still running (harness.mjs openPasses). A pass the stop ended before its harness reported dollars (a Claude run
 * prints them only in its last line) is a run of unknown cost as its record says (usage.mjs UNKNOWN_WHY), never $0 and
 * never a reading of its stream; so is each pass still running.
 */
export function stoppedRecords(passes, open = []) {
  return [...(passes || []), ...open].filter(Boolean);
}

/** The restart's record on the issue (logic.mjs restartedAt reads it): one per restart, keyed by its time. */
export const restartMarker = (issue, at) => marker(issue, "restart", String(at).replace(/[^0-9TZ]/g, ""));

/** The fields of a restart record's comment (its JSON line), or null. */
export function restartRecordOf(comment) {
  const m = /^<!-- pendulum:\d+:restart:[0-9TZ]+ -->\n<!-- pendulum:restart (\{[^\n]*\}) -->/.exec(comment?.body || "");
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

/**
 * The command that keeps the commits of Objective `issue`'s deleted branch, last at `head`, on `repo` (OWNER/NAME): a
 * new branch `pendulum/<issue>-before-restart`, made through GitHub's API, so it runs outside a clone and never takes the
 * name the restarted run builds on.
 */
export const restoreCommand = (repo, issue, head) => `gh api repos/${repo}/git/refs -f ref=refs/heads/pendulum/${issue}-before-restart -f sha=${head}`;

/**
 * The record's body: the restart's time (when the label was applied), who applied it, and, said plainly before
 * anything else, what the restart discards: the earlier PR with its review and the deleted branch's commits, with the
 * last commit and the command that keeps its commits (restoreCommand). Written before the restart discards anything.
 */
export const restartRecord = ({ repo, issue, at, by = null, pr = null, head = null }) => {
  const lost = [pr ? `pull request #${pr}, closed with its review (its commits and review stay readable there)` : "", head ? `the commits on \`pendulum/${issue}\`, whose branch is deleted (its last commit is ${head}; \`${restoreCommand(repo, issue, head)}\` keeps its commits)` : ""].filter(Boolean);
  const discards = lost.length ? ` This restart discards the earlier work and the spend on it: ${lost.join(", and ")}.` : "";
  return `<!-- pendulum:restart ${JSON.stringify({ at, ...(by ? { by } : {}), ...(pr ? { pr } : {}), ...(head ? { head } : {}) })} -->\nPendulum restarted this Objective from the issue's current text (\`${RESTART_LABEL}\`, applied ${at}${by ? ` by ${by}` : ""}).${discards} The earlier plan and the comments from before the restart do not feed the restarted run; it starts from the default branch.`;
};

/** A restart Pendulum could not finish as asked (a ruleset keeps the branch): the dispatcher Blocks with `fix`. */
export class RestartRefused extends Error {
  constructor(message, fix) {
    super(message);
    this.code = "restart-refused";
    this.fix = fix;
  }
}

/**
 * Restart the issue's Objective from its current text (`at`: when the restart label was applied, `by`: who applied it),
 * once no stage of it runs: the restart's record first (the PR and the branch's head an earlier try of this restart
 * recorded are kept, once they are gone); the earlier PR out of the merge queue and its review label off; the
 * pendulum/<issue> branch deleted, read back after a refusal (only one gone counts: a ruleset answers 422 and keeps it, a
 * token that may not delete it gets a 403). A step GitHub refuses up to there, for good (github.mjs transientError),
 * has discarded nothing: RestartRefused. The PR then commented with a link to the record and
 * closed (its history stays on it); the plan comment and its exit records retired (their markers renamed, their
 * text kept); and, unless another loop finished this restart meanwhile (its label already off), every state label off,
 * the card in Queued, and the restart label off last. Each step is idempotent, so a restart cut off halfway is finished
 * by the next tick. Throws when another step fails: the label stays and the next tick tries again.
 */
export async function restartObjective(repo, issue, { at, by = null, project = undefined }, opts) {
  return drive(restartSteps(issue, { repo: repo.full, at, by, project }), stopIO(repo, opts));
}

/**
 * restartObjective's reads and writes as steps (steps.mjs, answered by stopIO), in its order: `{read: "issue"}`,
 * `{read: "comments"}`, `{read: "pr"}`, `{read: "head"}` (the branch's ref; a 404 thrown in is no branch), `{write:
 * "comment"}` (the record, first), per PR `{read: "queue"}` (a failure is not queued), `{read: "pull"}`, `{write:
 * "dequeue"}`, `{write: "unlabel"}`; `{write: "delete-branch"}` and `{read: "head"}` again (still there, or one of
 * the PR's two writes refused: `{write: "edit"}` retires the record, RestartRefused thrown); `{write: "drop-kept"}` (the heads its takes kept, dropDropped; a failure
 * logged); `{write: "comment"}` on the PR, `{read: "pull"}`, `{write:
 * "close"}` (an open one only); `{write: "edit"}` per plan or exit-records comment retired; `{read: "issue"}` again, `{write:
 * "state"}`, `{read: "project"}` (unless given), `{write: "card"}` (a failure logged) and the restart label off last.
 */
export function* restartSteps(issue, { repo, at, by = null, project = undefined }) {
  const key = restartMarker(issue, at);
  const stamp = String(at).replace(/[^0-9TZ]/g, "");
  // The label gone already: another loop finished this restart (or a person took the label off). Nothing to do.
  const labelled = (i) => (i?.labels || []).some((l) => (typeof l === "string" ? l : l?.name) === RESTART_LABEL);
  if (!labelled(yield { read: "issue", number: issue })) return { pr: null, head: null, finished: false };
  const comments = yield { read: "comments", number: issue };
  const prior = restartRecordOf(comments.find((c) => (c.body || "").startsWith(key) && trustedAuthor(c)));
  const pr = yield { read: "pr", issue };
  function* headNow() {
    try {
      return (yield { read: "head", issue })?.object?.sha ?? null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }
  const head = yield* headNow();
  const fields = { repo, issue, at, by: by ?? prior?.by ?? null, pr: pr?.number ?? prior?.pr ?? null, head: head ?? prior?.head ?? null };
  const record = yield { write: "comment", number: issue, key, body: restartRecord(fields) };
  // Nothing was discarded: the record is retired (its marker renamed), so no reader takes it for a restart and drops the
  // plan, the exit records or the decisions from before it.
  function* refuse(what, fix) {
    const id = record?.id ?? comments.find((c) => (c.body || "").startsWith(key) && trustedAuthor(c))?.id;
    if (id) yield { write: "edit", id, body: `${marker(issue, "restart-undone", stamp)}\nPendulum could not restart this Objective: ${what}. Nothing was discarded.` };
    throw new RestartRefused(`the restart could not go on: ${what}`, `${fix}, then apply \`${RESTART_LABEL}\` again`);
  }
  const said = (e) => String(e?.message || e).slice(0, 160);
  function* onPr(write, what, by) {
    try {
      yield write;
    } catch (e) {
      if (transientError(e)) throw e;
      yield* refuse(`GitHub would not let it take ${what} (${said(e)})`, `let Pendulum's token write pull requests, or take ${by} yourself`);
    }
  }
  if (pr?.number) {
    let queued;
    try {
      queued = yield { read: "queue", pr: pr.number };
    } catch {
      queued = null;
    }
    if (queued) {
      const id = pr.node_id ?? (yield { read: "pull", pr: pr.number }).node_id;
      yield* onPr({ write: "dequeue", id }, `PR #${pr.number} out of the merge queue`, "it out");
    }
    yield* onPr({ write: "unlabel", number: pr.number, label: REVIEW_LABEL }, `\`${REVIEW_LABEL}\` off PR #${pr.number}`, "it off");
  }
  if (head) {
    let kept = null;
    try {
      yield { write: "delete-branch", issue };
    } catch (e) {
      if (transientError(e)) throw e;
      kept = e;
    }
    if (yield* headNow()) yield* refuse(`GitHub kept its branch \`pendulum/${issue}\`${kept ? ` (${said(kept)})` : ""}`, `let Pendulum delete \`pendulum/*\` branches (its token's Contents write and, where a ruleset protects them, the bypass list or a rule that leaves them out), or delete \`pendulum/${issue}\` yourself`);
  }
  // The heads its takes kept (droppedRef) are the discarded work's too.
  try {
    yield { write: "drop-kept", issue };
  } catch (e) {
    log(`#${issue} restart: the heads its takes kept were not deleted: ${String(e?.message || e).slice(0, 120)}`);
  }
  // The PR the record names: GitHub closed it when its branch went, so a retry finds it closed and still comments on it.
  if (fields.pr) {
    const link = record?.html_url ? ` ([the restart](${record.html_url}))` : "";
    yield { write: "comment", number: fields.pr, key: marker(issue, "restarted", stamp), body: `Pendulum: #${issue} was restarted from its current text${link}. This pull request is closed and its branch deleted; its commits and review stay here. The restarted run opens a new one.` };
    // Only an open PR is closed: one the merge queue merged before this retry stays as it is (closing it fails every tick).
    if ((yield { read: "pull", pr: fields.pr })?.state === "open") yield { write: "close", pr: fields.pr };
  }
  // The earlier plan and exit records, kept readable under markers no reader looks for.
  const retire = [
    [`${marker(issue, "plan")}`, `${marker(issue, "restarted-plan")}`],
    // The earlier run's exit records: the restarted Objective has none (reconcile.mjs exitsOf).
    exitsRetire(issue),
  ];
  for (const c of comments) {
    const hit = retire.find(([from]) => (c.body || "").startsWith(from));
    if (!hit || !trustedAuthor(c)) continue;
    yield { write: "edit", id: c.id, body: `${hit[1]}${c.body.slice(hit[0].length)}` };
  }
  // Another loop that finished this restart first may have started the Objective since: its Running label stays.
  if (!labelled(yield { read: "issue", number: issue })) return { pr: fields.pr, head: fields.head, finished: false };
  yield { write: "state", number: issue };
  if (project === undefined) {
    try {
      project = yield { read: "project" };
    } catch {
      project = null;
    }
  }
  try {
    yield { write: "card", project, number: issue };
  } catch (e) {
    log(`#${issue} restart: card: ${String(e?.message || e).slice(0, 120)}`);
  }
  yield { write: "unlabel", number: issue, label: RESTART_LABEL };
  return { pr: fields.pr, head: fields.head, finished: true };
}
