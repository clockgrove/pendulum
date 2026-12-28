// `pendulum:active`: on an Objective's issue and its open PR exactly while a work or review stage holds it, so a person
// sees on GitHub what runs now. The lease is the fact and this label only shows it: no code decides anything by it, and
// a write of it that fails is logged and ends nothing.
//
// The stage itself puts it on as it takes its lease (act.mjs beginStage) or opens its PR (handoff.mjs publishPr), and
// takes it off before it lets the lease go (act.mjs endLease), on every route. A stage that died leaves it on: the loop
// that ran it takes it off, or the dispatcher's tick that reads no stage's live lease on the issue.
//
// Beside it the issue and its open PR carry one status label, which says where the Objective stands (reconcile.mjs
// prStatus). The stage writes its own with `pendulum:active`; between stages the dispatcher's tick does, when it differs
// from what they show. A tick reads its facts minutes before it writes, so it asks again who holds the Objective just
// before (tickSteps): the running stage's own status wins, and the last write leaves one.
//
// The issue's label goes on first and comes off last, so a PR never carries it without its issue, which is where a
// later pass looks for one left on.
import { addLabels, githubNow, listComments, ownHeadPrs, primeWriters, removeLabel, rest } from "./github.mjs";
import { log } from "./inputs.mjs";
import { PR_STATUS, STATE_LABELS, exitsOf, holds, issueStatus, leaseOf, stageRuns, stageStatus } from "./reconcile.mjs";
import { drive } from "./steps.mjs";

export const ACTIVE_LABEL = "pendulum:active";
export const ACTIVE_SPEC = Object.freeze({ color: "0E8A16", description: "A Pendulum stage is working on this now" });

const names = (x) => (x?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
export const showsActive = (x) => names(x).includes(ACTIVE_LABEL);

/** A call of this label's: one try, no wait for a rate limit or the network, so it never holds a stage up. */
const once = (opts) => ({ ...opts, holdWait: false, deadlineAt: Date.now() });
const failed = (issue) => (e) => log(`#${issue}: ${ACTIVE_LABEL}: ${String(e?.message || e).slice(0, 120)}`);

/**
 * The label off Objective `issue` and its PRs (`prs`, else the ones GitHub shows it on), then the lease read: when a
 * stage of another holder than `holder` runs by then, it took the lease as this one ended and its label may be what
 * came off, so the label goes back on. A stage takes its lease before it puts the label on, so one that begins after
 * that read puts its own on after this removal. Returns whether it went back on.
 */
export function* offSteps(issue, { prs = null, holder = null } = {}) {
  const on = prs ?? (yield { read: "prs", issue });
  for (const n of [...on, issue]) yield { write: "off", number: n };
  const lease = yield { read: "lease", issue };
  if (!stageRuns(lease) || holds(lease.holder, holder)) return false;
  for (const n of [issue, ...on]) yield { write: "on", number: n };
  return true;
}

/**
 * What a tick does with an issue that shows the label: nothing while a stage's lease on it is live, or who holds it
 * cannot be read; else the label comes off (offSteps). `lease`: as the tick read it. One not live there may be by now, so
 * it is read here before anything comes off.
 */
export function* leftSteps(issue, lease = null) {
  if (lease?.unread || stageRuns(lease)) return false;
  const now = yield { read: "lease", issue };
  if (now?.unread || stageRuns(now)) return false;
  yield* offSteps(issue);
  return true;
}

/** The status labels among a PR's `labels`; an issue's are issueStatus. */
const pullStatus = (labels) => labels.filter((l) => l in PR_STATUS);

/**
 * Issue or PR `number` shows `want` alone of its status labels (`own`), `shown` those last read on it: the new one on
 * (with `also`, in the same call), then the others off, so it is never without one. The others are those in GitHub's
 * answer to the add, since another writer may have put one on after `shown` was read: of two that write at once, the
 * later one's stays, alone. Nothing when it shows it already, or for a null `want`; for "" they all come off. Returns
 * what it carried by then.
 */
export function* statusSteps(number, shown, want, { also = [], own = pullStatus } = {}) {
  const on = [...also, ...(want && (also.length || !shown.includes(want)) ? [want] : [])];
  const answer = on.length ? yield { write: "on", number, labels: on } : null;
  const there = Array.isArray(answer) ? own(names({ labels: answer })) : shown;
  if (want !== null) for (const label of there) if (label !== want) yield { write: "off", number, label };
  return there;
}

/**
 * What a tick writes of Objective `issue`'s status `want` (reconcile.mjs prStatus): on the issue, which carries `labels`
 * (null: nothing on it), and on its open PR `pr` (prFact); then the labels `off` come off the issue. Before a write it
 * reads who holds the Objective now: a stage that runs by then shows its own status, and one that ran as the tick read
 * its facts (`ran`) and has ended leaves it to the next tick. A status that came on since the tick's listing is another
 * writer's, maybe a stage's that began after that read, so it reads once more. A `want` that is a state label too is
 * project's to put on the issue (reconcile.mjs): only the others come off there.
 */
export function* tickSteps({ issue, labels = null, pr = null, want, ran = false, off = [] }) {
  const places = [];
  if (labels) places.push({ number: issue, shown: issueStatus(labels), own: issueStatus, want: STATE_LABELS.includes(want) ? "" : want });
  if (pr) places.push({ number: pr.number, shown: pr.status, own: pullStatus, want });
  // The status of the stage that runs now, "" for none, null when unread.
  const running = function* () {
    const { lease, exits } = yield { read: "stage", issue };
    return lease?.unread ? null : stageRuns(lease) ? stageStatus(lease.action, exits, pr?.number ?? null) : "";
  };
  if (places.some((p) => p.want !== null && p.shown.join() !== p.want)) {
    let now = yield* running();
    if (now !== null && (now || !ran)) {
      for (const p of places) {
        const put = now || p.want;
        const there = yield* statusSteps(p.number, p.shown, put, p);
        if (there.every((l) => l === put || p.shown.includes(l))) continue;
        now = (yield* running()) || now;
        if (now) yield* statusSteps(p.number, put ? [put] : [], now, p);
      }
    }
  }
  for (const label of off) yield { write: "off", number: issue, label };
}

/** What a draft Objective shows, `pr` its open PR if it has one: none without it, and null until the stop has made it a draft. */
export const draftStatus = (pr) => (!pr ? "" : pr.draft ? "pendulum:paused" : null);

/** The labels of `answer` (what GitHub shows after an add) that it made itself, bare, because the repository had none of the name. */
export const bareOf = (answer, added) => (Array.isArray(answer) ? answer : []).filter((l) => added.includes(l?.name) && l.color === "ededed" && !l.description).map((l) => l.name);

/** `lease` as one whose stage is paused when `over(holder)` says its holder runs nothing: a live record a stopped or dead loop left. */
export const restingLease = (lease, over) => (over && lease?.live && !lease.paused && over(lease.holder) ? { ...lease, paused: true } : lease);

/** The GitHub call of each step above; `over`: restingLease's. A label its first use made gets its colour and description then. */
const io = (repo, opts, over = null) => async (s) => {
  if (s.write === "off") return removeLabel(repo, s.number, s.label ?? ACTIVE_LABEL, once(opts));
  if (s.write) {
    const labels = s.labels ?? [ACTIVE_LABEL];
    const answer = await addLabels(repo, s.number, labels, once(opts));
    for (const name of bareOf(answer, labels)) await rest(`repos/${repo.full}/labels/${encodeURIComponent(name)}`, { ...once(opts), method: "PATCH", body: PR_STATUS[name] ?? ACTIVE_SPEC }).catch(failed(s.number));
    return answer;
  }
  if (s.read === "prs") return ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${s.issue}`)}&per_page=100`, once(opts))).filter(showsActive).map((p) => p.number);
  const writersKnown = await primeWriters(repo, once(opts));
  const comments = await listComments(repo, s.issue, { ...once(opts), fresh: true });
  const lease = restingLease(leaseOf(comments, s.issue, githubNow(), { writersKnown }), over);
  return s.read === "lease" ? lease : { lease, exits: exitsOf(comments, s.issue, { writersKnown }).records ?? [] };
};

/** offSteps for a stage of `holder`'s that ended without taking its own label off. Never throws. */
export const dropActive = (repo, issue, holder, opts) => drive(offSteps(issue, { holder }), io(repo, opts)).catch(failed(issue));
/** leftSteps for a tick (`over`: restingLease's). Never throws. */
export const tidyActive = (repo, issue, lease, opts, over) => drive(leftSteps(issue, lease), io(repo, opts, over)).catch(failed(issue));

/** Whether tickSteps has anything to do for `shows`, its argument. */
export const statusOwed = (shows) => !tickSteps(shows).next().done;
/** tickSteps on GitHub (`over`: restingLease's). Never throws: the next tick sees what is left to write. */
export const showStatus = (repo, shows, opts, over) => drive(tickSteps(shows), io(repo, opts, over)).catch(failed(shows.issue));

/**
 * The label over one stage's life, its writes made by `perform` (offSteps' steps): `add(n, {status, shown})` puts it on
 * issue or PR `n` with its `status` in place of those `shown` (statusSteps; the issue's first, from `first`),
 * once each, in order and in the background, and on nothing more once one failed; `end()` waits for the write in flight
 * and takes it off all of them.
 */
export function activeStage(issue, holder, perform, note = failed(issue), first = {}) {
  const on = [];
  let last = Promise.resolve();
  const add = (n, { status = null, shown = [], own } = {}) => {
    if (on.includes(n)) return;
    on.push(n);
    last = last.then(() => drive(statusSteps(n, shown, status, { also: [ACTIVE_LABEL], own }), perform));
    last.catch(() => {});
  };
  add(issue, first);
  return {
    add,
    end: async () => {
      await last.catch(note);
      await drive(offSteps(issue, { prs: on.filter((n) => n !== issue), holder }), perform).catch(note);
    },
  };
}

// The stage this process runs, from its lease to its end.
let stage = null;
/** This process's `action` stage of an Objective with `facts` began under `holder`'s lease. Waits for nothing. */
export function beginActive(repo, issue, action, { pr, exits, labels }, holder, opts) {
  const open = pr?.state === "open";
  const status = stageStatus(action, exits, open ? pr.number : null);
  stage = activeStage(issue, holder, io(repo, opts), undefined, { status, shown: issueStatus(labels), own: issueStatus });
  if (open) stage.add(pr.number, { status, shown: pr.status });
}
/** PR `n` is the running stage's own, just opened; nothing in a process that runs none. */
export const activePr = (n) => stage?.add(n, { status: stageStatus("work", [], n) });
/** The stage ended: the label off, before its lease goes. Nothing in a process that runs none. */
export async function endActive() {
  const was = stage;
  stage = null;
  await was?.end();
}
