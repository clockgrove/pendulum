// `pendulum:active`: on an Objective's issue and its open PR exactly while a work or review stage holds it, so a person
// sees on GitHub what runs now. The lease is the fact and this label only shows it: no code decides anything by it, and
// a write of it that fails is logged and ends nothing.
//
// The stage itself puts it on as it takes its lease (act.mjs beginStage) or opens its PR (handoff.mjs publishPr), and
// takes it off before it lets the lease go (act.mjs endLease), on every route. A stage that died leaves it on: the loop
// that ran it takes it off, or the dispatcher's tick that reads no stage's live lease on the issue.
//
// The issue's label goes on first and comes off last, so a PR never carries it without its issue, which is where a
// later pass looks for one left on.
import { addLabels, githubNow, listComments, ownHeadPrs, primeWriters, removeLabel, rest } from "./github.mjs";
import { log } from "./inputs.mjs";
import { holds, leaseOf, stageRuns } from "./reconcile.mjs";
import { drive } from "./steps.mjs";

export const ACTIVE_LABEL = "pendulum:active";
export const ACTIVE_DESCRIPTION = "A Pendulum stage is working on this now";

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

/** The GitHub call of each step above. */
const io = (repo, opts) => async (s) => {
  if (s.write) return s.write === "on" ? addLabels(repo, s.number, [ACTIVE_LABEL], once(opts)) : removeLabel(repo, s.number, ACTIVE_LABEL, once(opts));
  if (s.read === "prs") return ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${s.issue}`)}&per_page=100`, once(opts))).filter(showsActive).map((p) => p.number);
  const writersKnown = await primeWriters(repo, once(opts));
  return leaseOf(await listComments(repo, s.issue, { ...once(opts), fresh: true }), s.issue, githubNow(), { writersKnown });
};

/** offSteps for a stage of `holder`'s that ended without taking its own label off. Never throws. */
export const dropActive = (repo, issue, holder, opts) => drive(offSteps(issue, { holder }), io(repo, opts)).catch(failed(issue));
/** leftSteps for a tick. Never throws. */
export const tidyActive = (repo, issue, lease, opts) => drive(leftSteps(issue, lease), io(repo, opts)).catch(failed(issue));

/**
 * The label over one stage's life, its writes made by `perform` (offSteps' steps): `add(n)` puts it on issue or PR `n`,
 * once each, in order and in the background, and on nothing more once one failed; `end()` waits for the write in flight
 * and takes it off all of them.
 */
export function activeStage(issue, holder, perform, note = failed(issue)) {
  const on = [];
  let last = Promise.resolve();
  const add = (n) => {
    if (on.includes(n)) return;
    on.push(n);
    last = last.then(() => perform({ write: "on", number: n }));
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
/** This process's stage of `issue` began under `holder`'s lease, its open PR `pr` (null for none). Waits for nothing. */
export function beginActive(repo, issue, pr, holder, opts) {
  stage = activeStage(issue, holder, io(repo, opts));
  if (pr) stage.add(pr);
}
/** PR `n` is the running stage's; nothing in a process that runs none. */
export const activePr = (n) => stage?.add(n);
/** The stage ended: the label off, before its lease goes. Nothing in a process that runs none. */
export async function endActive() {
  const was = stage;
  stage = null;
  await was?.end();
}
