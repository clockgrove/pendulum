// An Objective that needs a person's attention (#1269 follow-on): one stalled with nothing on any route to take it on,
// as `pendulum wait` (its `stalled` line) and `pendulum status` (each row's `attention`) tell it. Pure: decided on the
// facts reconcile reads (reconcile.mjs readFacts: the lease, the exit records, the newest stage card, the PR) and
// reconcile's own decision, never on prose, and never on a clock: record times are compared only with each other.
//
// A live lease is a stage running, however long it runs: never a stall. A lease that expired with no exit record is the
// lost-stage rule's, which relaunches or Blocks it, except a local loop's, which waits for that machine's serve: told as
// `loop-away`, the one stall whose way on is that serve rather than a resume.
import { resumeCommand } from "./activation.mjs";
import { REVIEW_LABEL, isPendulumApp, isPendulumAppBot, isSelf } from "./logic.mjs";

/** The stalls attentionOf tells, in its order. */
export const ATTENTION_KINDS = Object.freeze(["loop-away", "exit-missing", "pr-closed", "drafted-silently", "review-unlabelled"]);

/** The decisions after a stage that only wait: nothing starts, so a stage that went silent stays so. */
const QUIET = new Set(["wait", "nothing", "merge"]);
/** The exits that answer a PR made a draft: Pendulum's Block and Question draft it and record why. */
const DRAFT_RECORDS = new Set(["blocked", "question"]);
/** The exits a stage card's end names that a stage records (reconcile.mjs EXIT_KINDS less a pass's own). */
const STAGE_EXITS = new Set(["delivered", "question", "blocked", "waiting", "paused", "stopped", "cancelled"]);
const decisionOf = (d) => ({ state: d.state, action: d.action, ...(d.event ? { event: d.event } : {}) });

const iso = (t) => (Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : Number.isFinite(t) ? new Date(t).toISOString() : null);
const after = (a, b) => Number.isFinite(Date.parse(a)) && (!Number.isFinite(Date.parse(b)) || Date.parse(a) > Date.parse(b));
const exitOf = (x) => (x ? { kind: x.kind, stage: x.stage ?? null, at: x.at ?? null } : null);

/** The host a local loop's lease holder names (local.mjs holderId: `host:pid:nonce:machine:boot`, its stages' with `:<stage>:<n>`). */
export const holderHost = (holder) => String(holder ?? "").split(":")[0] || null;

/**
 * The newest `convert_to_draft` on a PR's timeline (`events`), as `{at, own}`: `own` when Pendulum made it: through its
 * App (this login too, when it is a bot's: on Actions Pendulum runs as its App), or, on a `local` Objective, as this
 * login, which a local loop writes as. On any other Objective a draft by this login, a person's, is a hold (a maintainer
 * running this command), never Pendulum's. Null when the PR was never a draft.
 */
export function draftedOf(events, { local = false } = {}) {
  const e = (events || []).filter((x) => x?.event === "convert_to_draft" && Number.isFinite(Date.parse(x.created_at))).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1);
  if (!e) return null;
  const by = { user: e.actor ?? null, performed_via_github_app: e.performed_via_github_app ?? null };
  return { at: e.created_at, own: isPendulumApp(by) || isPendulumAppBot(by) || (isSelf(by) && (local || e.actor?.type === "Bot")), actor: e.actor?.login ?? null };
}

/**
 * Whether Objective `facts` (reconcile.mjs readFacts, with `drafted`: draftedOf of its PR's timeline, when read) needs
 * attention, given reconcile's `decision` on those facts: null, or `{kind, reason, since, until, evidence, command}`:
 * - `loop-away`: a local loop's lease expired with no exit record, and reconcile waits for that machine's serve
 *   (`local-pause`); `until` is when it Blocks, `command` is `pendulum serve`, on the host its holder names;
 * - `exit-missing`: no lease, and the newest stage card is newer than the newest exit record with no record of its own
 *   (it never wrote its end, or the exit its end names is not the newest record), while the decision only waits;
 * - `pr-closed`: the decision waits for the PR to open again (`pr`): closed unmerged, or gone;
 * - `drafted-silently`: the decision waits for the PR to be marked ready (`ready`), Pendulum made it a draft, and no
 *   Block or Question record follows that;
 * - `review-unlabelled`: a work stage delivered the PR and its review label is off with no review begun since: a person
 *   took it off, which is their decision, so nothing puts it back; `command` does.
 * `since`: when the stall began (the lease's last renewal, the card's start, the PR's close, its draft), the anchor
 * `pendulum wait` tells it once by. Every command not named here is `pendulum resume <n> [--repo o/r]` (`repo`).
 */
export function attentionOf(facts, decision, { repo = null } = {}) {
  const { issue, lease = null, exits = [], pr = null } = facts ?? {};
  if (!issue?.open || !issue.objective || issue.draft || issue.restart || !decision) return null;
  // A live lease is a stage that runs, however long; one that cannot be read is no fact to tell on.
  if (lease?.unread || lease?.live) return null;
  if (decision.event === "read") return null;
  const n = issue.number;
  const last = exits.at(-1) ?? null;
  const told = (kind, reason, since, evidence, { until = null, command = resumeCommand(n, repo) } = {}) => ({ kind, reason, since: iso(since), until: iso(until), evidence, command });

  if (decision.lost) {
    // Any other lost stage is the lost-stage rule's: it relaunches or Blocks it.
    if (!(decision.action === "wait" && decision.event === "local-pause" && lease)) return null;
    const host = holderHost(lease.holder);
    return told("loop-away", `the local loop on ${host} holding it for ${lease.action} stopped renewing its lease at ${iso(lease.renewed)}; it Blocks at ${iso(decision.until)} unless that machine's \`pendulum serve\` takes it up`, lease.renewed, { holder: lease.holder, host, action: lease.action, renewed: iso(lease.renewed), expires: iso(lease.expires), exit: exitOf(last) }, { until: decision.until, command: "pendulum serve" });
  }
  if (!QUIET.has(decision.action)) return null;

  const card = facts.progress ?? null;
  // A card still running whose stage wrote the newest record may be a stage that handed off on it (worker.mjs
  // handedOn) and has not written its end yet; one that ended on an exit the newest record is not, wrote none.
  const unrecorded = card && after(card.at, last?.at) && (card.ended === null ? last?.stage !== card.stage : !(last?.stage === card.stage && last?.kind === card.ended));
  if (!lease && unrecorded && (card.ended === null || STAGE_EXITS.has(card.ended))) {
    const end = card.ended === null ? "stopped reporting before its end" : `ended \`${card.ended}\``;
    return told("exit-missing", `its ${card.stage} stage ${end} with no exit record and no lease, so no route takes it on`, card.at, { card, exit: exitOf(last), decision: decisionOf(decision) });
  }
  if (decision.action === "wait" && decision.event === "pr") {
    const what = pr ? `PR #${pr.number} was closed without merging` : `its PR is gone (none open from pendulum/${n}, none its records name)`;
    return told("pr-closed", `${what}; nothing reopens it`, pr?.closedAt ?? last?.at, { pr: pr ? { number: pr.number, state: pr.state, closedAt: pr.closedAt ?? null } : null, exit: exitOf(last) });
  }
  if (decision.action === "wait" && decision.event === "ready" && facts.drafted?.own) {
    const d = facts.drafted;
    if (exits.some((x) => DRAFT_RECORDS.has(x.kind) && !after(d.at, x.at))) return null;
    return told("drafted-silently", `Pendulum made PR #${pr?.number} a draft with no Block or Question recorded after it, so it waits for a ready mark no one was asked for`, d.at, { pr: pr?.number ?? null, drafted: d, exit: exitOf(last) });
  }
  if ((decision.action === "merge" || decision.action === "nothing") && last?.kind === "delivered" && last.stage === "work" && pr?.state === "open" && !pr.draft && !pr.review && !(card?.stage === "review" && after(card.at, last.at))) {
    return told("review-unlabelled", `PR #${pr.number} was delivered and its \`${REVIEW_LABEL}\` label came off before a review began, so nothing reviews or merges it until the label is back`, last.at, { pr: pr.number, exit: exitOf(last), decision: decisionOf(decision) }, { command: `gh pr edit ${pr.number}${repo ? ` --repo ${repo}` : ""} --add-label ${REVIEW_LABEL}` });
  }
  return null;
}

/** The states an Objective waits for a person in, whatever loop runs. */
const PERSON_STATES = new Set(["Draft", "Blocked", "Question"]);

/**
 * Whether a started Objective waits for a local loop that is not here, as `pendulum start`, `status` and `doctor` tell
 * it: null, or an attention of kind `no-serve`, whose `command` starts a serve in `checkout` (a clone of `repo`, null
 * when none is known). `local`: it is labelled pendulum:local; `state`: its state; `lease`: its lease (reconcile.mjs
 * leaseOf); `serve`: the serve of `repo` on this machine (local.mjs repoServe). Null while a serve runs or may here, and
 * under a live lease, which some machine's loop holds, or one that cannot be read. A serve on another machine cannot be
 * seen from here, so the reason speaks of this machine alone.
 */
export function noServeOf({ local, state, lease = null }, { repo, serve = null, checkout = null }) {
  if (!local || PERSON_STATES.has(state) || lease?.live || lease?.unread || (serve && serve.running !== false)) return null;
  return { kind: "no-serve", reason: `no serve for ${repo} runs on this machine, so nothing here takes up a local Objective`, since: null, until: null, evidence: {}, command: `pendulum serve --checkout ${checkout ?? "<CLONE>"}` };
}

/** One stall (attentionOf) as status prints it: `#42 needs attention: <reason>. Run: <command>`. */
export const attentionText = (n, a) => `#${n} needs attention: ${a.reason}. Run: ${a.command}${a.kind === "loop-away" && a.evidence?.host ? ` on ${a.evidence.host}` : ""}`;

/** The key `pendulum wait` tells a stall once by: its Objective, kind and start (seconds). */
export const attentionAnchor = (n, a) => `${n}:${a.kind}:${Math.floor(Date.parse(a.since) / 1000) || 0}`;
