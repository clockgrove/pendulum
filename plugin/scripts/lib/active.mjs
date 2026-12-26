// `pendulum:active`: on an Objective's issue and its open PR exactly while a work or review stage holds it, so a person
// sees on GitHub what runs now. The lease is the fact and this label only shows it: no code decides anything by it, and
// a write of it that fails is logged and ends nothing.
//
// The stage itself puts it on as it takes its lease (act.mjs beginStage) or opens its PR (handoff.mjs publishPr), and
// takes it off before it lets the lease go (act.mjs endLease), on every route. A stage that died leaves it on: the loop
// that ran it takes it off, or the dispatcher's tick that reads no stage's live lease on the issue.
//
// Beside it an open PR carries one status label, which says where it stands (reconcile.mjs prStatus). The stage writes its
// own with `pendulum:active`; between stages the dispatcher's tick does, when it differs from what the PR shows.
//
// The issue's label goes on first and comes off last, so a PR never carries it without its issue, which is where a
// later pass looks for one left on.
import { addLabels, githubNow, listComments, ownHeadPrs, primeWriters, removeLabel, rest } from "./github.mjs";
import { log } from "./inputs.mjs";
import { PR_STATUS, holds, leaseOf, stageRuns, stageStatus } from "./reconcile.mjs";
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
 * cannot be read; else the label comes off (offSteps). `lease`: as the tick read it, read here when undefined.
 */
export function* leftSteps(issue, lease = undefined) {
  if (lease === undefined) lease = yield { read: "lease", issue };
  if (lease?.unread || stageRuns(lease)) return false;
  yield* offSteps(issue);
  return true;
}

/**
 * PR `number` shows `want` alone of the PR_STATUS labels, `shown` those it carries: the new one on (with `also`, in the
 * same call), then the others off, so it is never without one. Nothing when it shows it already, or for a null `want`.
 */
export function* statusSteps(number, shown, want, also = []) {
  const on = [...also, ...(want && !shown.includes(want) ? [want] : [])];
  if (on.length) yield { write: "on", number, labels: on };
  if (want) for (const label of shown) if (label !== want) yield { write: "off", number, label };
}

/** The labels of `answer` (what GitHub shows after an add) that it made itself, bare, because the repository had none of the name. */
export const bareOf = (answer, added) => (Array.isArray(answer) ? answer : []).filter((l) => added.includes(l?.name) && l.color === "ededed" && !l.description).map((l) => l.name);

/** The GitHub call of each step above. A label its first use made gets its colour and description then. */
const io = (repo, opts) => async (s) => {
  if (s.write === "off") return removeLabel(repo, s.number, s.label ?? ACTIVE_LABEL, once(opts));
  if (s.write) {
    const labels = s.labels ?? [ACTIVE_LABEL];
    const answer = await addLabels(repo, s.number, labels, once(opts));
    for (const name of bareOf(answer, labels)) await rest(`repos/${repo.full}/labels/${encodeURIComponent(name)}`, { ...once(opts), method: "PATCH", body: PR_STATUS[name] ?? ACTIVE_SPEC }).catch(failed(s.number));
    return answer;
  }
  if (s.read === "prs") return ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${s.issue}`)}&per_page=100`, once(opts))).filter(showsActive).map((p) => p.number);
  const writersKnown = await primeWriters(repo, once(opts));
  return leaseOf(await listComments(repo, s.issue, { ...once(opts), fresh: true }), s.issue, githubNow(), { writersKnown });
};

/** offSteps for a stage of `holder`'s that ended without taking its own label off. Never throws. */
export const dropActive = (repo, issue, holder, opts) => drive(offSteps(issue, { holder }), io(repo, opts)).catch(failed(issue));
/** leftSteps for a tick. Never throws. */
export const tidyActive = (repo, issue, lease, opts) => drive(leftSteps(issue, lease), io(repo, opts)).catch(failed(issue));

/** PR `number`'s status label written by a tick (statusSteps). Never throws: the next tick sees what is left to write. */
export const showStatus = (repo, number, shown, want, opts) => drive(statusSteps(number, shown, want), io(repo, opts)).catch(failed(number));

/**
 * The label over one stage's life, its writes made by `perform` (offSteps' steps): `add(n, {status, shown})` puts it on
 * issue or PR `n`, a PR's with its `status` in place of those `shown` (statusSteps),
 * once each, in order and in the background, and on nothing more once one failed; `end()` waits for the write in flight
 * and takes it off all of them.
 */
export function activeStage(issue, holder, perform, note = failed(issue)) {
  const on = [];
  let last = Promise.resolve();
  const add = (n, { status = null, shown = [] } = {}) => {
    if (on.includes(n)) return;
    on.push(n);
    last = last.then(() => drive(statusSteps(n, shown, status, [ACTIVE_LABEL]), perform));
    last.catch(() => {});
  };
  add(issue);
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
export function beginActive(repo, issue, action, { pr, exits }, holder, opts) {
  stage = activeStage(issue, holder, io(repo, opts));
  if (pr?.state === "open") stage.add(pr.number, { status: stageStatus(action, exits, pr.number), shown: pr.status });
}
/** PR `n` is the running stage's own, just opened; nothing in a process that runs none. */
export const activePr = (n) => stage?.add(n, { status: stageStatus("work", [], n) });
/** The stage ended: the label off, before its lease goes. Nothing in a process that runs none. */
export async function endActive() {
  const was = stage;
  stage = null;
  await was?.end();
}
