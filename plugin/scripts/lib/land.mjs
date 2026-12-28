// `pendulum handover <issue> --push` follows the hand-over's pull request to its merge. It waits for the required
// checks on the head, then merges exactly that head: it puts it in the merge queue with expectedHeadOid, or, with no
// queue, merges it with its `sha` (github.mjs mergeVerified). It never asks GitHub for auto-merge, which a repository
// without it refuses, and never enqueues while a required check is still running, which GitHub refuses then. A merge
// queue removal is read by GitHub's code: a conflict while the PR still merges cleanly goes back in once the default
// branch moved or the queue emptied; a PR that conflicts has GitHub update its branch, whose refusal stops it; any other
// drop, a person's removal, a red check, a review that is required, or a push nobody showed stops it with its reason
// and the exact next command. Merged, the issue's pendulum:handover label comes off.
//
// The landing is steps (steps.mjs): landSteps yields each read, write, wait and line it needs, and landDecision, a pure
// function of what was read and what it remembers, decides each move; landPr is the I/O. Reads are conditional where
// GitHub allows (the PR and its head's checks through an ETag cache, 304s outside the rate limit), every LAND_POLL_MS.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS_APPEAR_MS, checkRuns, commitStatuses, getPr, githubNow, graphql, mergeGroupRuns, mergeVerified, removeLabel, requiredChecks, rest, statusChecks, tokenScopes, transientError, updatePrBranch } from "./github.mjs";
import { HANDOVER_LABEL, addedWorkflows, patchFiles } from "./handover.mjs";
import { CONFLICT_CODE, QUEUE_TRIES, WORKFLOWS_DIR, evaluateChecks, latestByName, settledRun } from "./logic.mjs";
import { exec } from "./proc.mjs";
import { drive } from "./steps.mjs";

/** How often the landing reads the PR again: its own reads are conditional, and a GraphQL read comes only once checks are green. */
export const LAND_POLL_MS = 30_000;
/** The exit codes of `pendulum handover --push`: merged, stopped (red checks, a drop, closed, refused), a conflict, --timeout, a person's turn. */
export const LAND_EXIT = { merged: 0, stopped: 1, conflict: 2, timeout: 3, person: 4 };
/** GitHub's refusals of one merge or enqueue, with nothing read explaining them, before the landing stops. */
export const LAND_REFUSALS = 3;
/** GitHub's transient failures in a row (its 5xx, a network drop), each tried again at the next read, before the landing stops. */
export const LAND_READ_FAILS = 5;
/**
 * How long, from the head's first read, a required check may have no run, or only a run that never started (queued,
 * waiting), while other runs on the head are still going (a required job behind `needs:` reports only once its upstream
 * jobs end): past it, with no required check in progress, it holds the landing no longer. A missing one with nothing
 * running at all: CHECKS_APPEAR_MS. A required check in progress is waited for.
 */
export const LAND_MISSING_MS = 60 * 60_000;
/**
 * GitHub's mergeable_state values under which a PR merges by its own rules, so the merge endpoint is no bypass of them:
 * clean, unstable (a non-required check is red) and has_hooks. `blocked` (a rule still holds it) and `behind` (strict
 * checks want it up to date) are never merged through: a repository's admin or bypass actor would merge past them.
 */
const MERGES_CLEAN = new Set(["clean", "unstable", "has_hooks"]);
/** How long GitHub may take to merge the default branch into the PR's branch after it accepted the update. */
export const LAND_UPDATE_MS = 5 * 60_000;

const short = (sha) => String(sha ?? "").slice(0, 7);
const codeOf = (c) => (typeof c === "string" && c ? c.toLowerCase() : "unknown");

/** The PR as GitHub's REST answer has it, what the landing reads of it. */
export function prFacts(p) {
  return {
    state: p?.merged || p?.merged_at ? "merged" : p?.state === "closed" ? "closed" : "open",
    draft: !!p?.draft,
    head: p?.head?.sha ?? null,
    headRef: p?.head?.ref ?? null,
    base: p?.base?.ref ?? null,
    mergeable: typeof p?.mergeable === "boolean" ? p.mergeable : null,
    mergeableState: p?.mergeable_state ?? null,
    mergeCommit: p?.merge_commit_sha ?? null,
    url: p?.html_url ?? null,
    title: p?.title ?? "",
    body: p?.body ?? "",
  };
}

/**
 * The required checks (`names`) on a head, from its check runs and commit statuses as GitHub lists them:
 * evaluateChecks's `{done, green, missing, pending}`, `failed` as `{name, conclusion, url}`, `running`, the names of the
 * check runs and statuses on the head still going, required or not, sorted, and `queued`, the pending required checks
 * whose latest run has not started (queued, waiting, requested; a pending commit status is a reported one).
 */
export function checkFacts(names, runs, statuses) {
  const all = [...(runs || []).map((r) => ({ ...settledRun(r), url: r.html_url ?? r.details_url ?? null })), ...statusChecks({ statuses }).map((c, i) => ({ ...c, url: statuses[i]?.target_url ?? null }))];
  const state = evaluateChecks(names || [], all);
  const latest = latestByName(all);
  const running = [...new Set(all.filter((r) => r.status !== "completed").map((r) => r.name))].sort();
  const queued = state.pending.filter((name) => latest.get(name)?.status !== "in_progress");
  return { ...state, failed: state.failed.map((f) => ({ name: f.name, conclusion: f.conclusion, url: latest.get(f.name)?.url ?? null })), running, queued };
}

/**
 * GATE_QUERY's answer as the landing reads it: `queue`, whether the base branch has a merge queue (GitHub's
 * mergeQueue(branch:), set by a ruleset or by branch protection alike), the PR's place in it, its removals and review.
 */
export function gateFacts(d) {
  const p = d?.repository?.pullRequest;
  return {
    queue: !!d?.repository?.mergeQueue,
    in: !!p?.isInMergeQueue,
    entry: p?.mergeQueueEntry ? { state: p.mergeQueueEntry.state ?? null, position: p.mergeQueueEntry.position ?? null } : null,
    entries: Number(d?.repository?.mergeQueue?.entries?.totalCount) || 0,
    baseOid: d?.repository?.ref?.target?.oid ?? null,
    review: p?.reviewDecision ?? null,
    removals: (p?.timelineItems?.nodes || []).filter((e) => e?.createdAt).map((e) => ({ at: e.createdAt, reason: e.reason ?? null, actor: e.actor?.login ?? null, person: e.actor?.__typename === "User" })),
  };
}
const GATE_QUERY = `query($owner: String!, $name: String!, $n: Int!, $ref: String!, $branch: String!) { repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid } } mergeQueue(branch: $branch) { entries { totalCount } } pullRequest(number: $n) { isInMergeQueue reviewDecision mergeQueueEntry { state position } timelineItems(itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT], last: 20) { nodes { ... on RemovedFromMergeQueueEvent { createdAt reason actor { login __typename } } } } } } }`;

/**
 * What the landing remembers from one read to the next: `since`, GitHub's time it started (a queue removal before it
 * is an earlier run's); `handled`, the newest removal it has read; `verified`, the head it checked carries the diff
 * shown (headCarries), first read at `headAt`; `queued`, enqueued with no removal read since (`lost` reads out of the
 * queue with none); `drops`, the queue's removals for a conflict on that head; `dropBase`, the default branch's commit
 * at the newest, while it waits to go back in; `updated` (at `updatedAt`), the head GitHub was asked to update;
 * `refusals`, GitHub's unexplained refusals of the merge; `said`, the key of the last line said; `poll`, the read count,
 * and `greenPoll`, the read that first found the checks green on `greenHead`.
 */
export const landMemory = (since) => ({ poll: 0, greenHead: null, greenPoll: null, since, handled: null, verified: null, headAt: null, queued: false, lost: 0, enqueuedAt: null, drops: 0, dropBase: null, updated: null, updatedAt: null, refusals: 0, scopes: undefined, said: null, fails: 0, writeFails: 0 });

/** The commands a stop names, each ready to run: `ctx` has the issue, the PR's number, the repository and the reruns. */
export function landCommands({ issue, number, repoFull, again, show }) {
  const r = `--repo ${repoFull}`;
  return {
    again: { why: "follow it to merge again", command: again },
    show: { why: "show the hand-over against the default branch as it is now", command: show },
    checks: { why: "see which required checks failed, with their links", command: `gh pr checks ${number} ${r}` },
    close: { why: "close this pull request and delete its branch, so a new --push can open one", command: `gh pr close ${number} ${r} --delete-branch` },
    view: { why: "read the pull request, its checks and reviews", command: `gh pr view ${number} ${r}` },
    ready: { why: "mark it ready for review", command: `gh pr ready ${number} ${r}` },
    scope: { why: "give your gh login the workflow scope GitHub asks for to merge a workflow change", command: "gh auth refresh -h github.com -s workflow" },
    label: { why: "take the hand-over label off the issue", command: `gh issue edit ${issue} ${r} --remove-label ${HANDOVER_LABEL}` },
    diff: { why: "read what merged", command: `gh pr diff ${number} ${r}` },
  };
}

/**
 * The landing's next move from what it read (`facts`: `pr` prFacts, `checks` checkFacts of its head, `gate` gateFacts
 * or null when not read) and what it remembers (`mem`, landMemory). `nowMs`: now, on GitHub's clock; `ctx.defaultBranch`,
 * the only base it lands on. Returns `{mem}` with one of: `merged` (the merge commit); `stop` (`{exit, outcome,
 * reason, failed, next}`, LAND_EXIT; `queueRuns` when the queue's own failed runs belong in `failed`); `verify`, the
 * head to check against the diff shown; `read: "gate"`, the queue and review facts it needs first; `write` ("enqueue",
 * "merge", "update"); or `wait`; and `event`, the line to say (`{event, key, ...}`, said once per key).
 */
export function landDecision(facts, mem, { nowMs, ctx }) {
  const { pr, checks = null, gate = null } = facts;
  const m = { ...mem };
  const c = landCommands(ctx);
  const n = `#${ctx.number}`;
  const stop = (exit, outcome, reason, more = {}) => ({ mem: m, stop: { exit, outcome, reason, failed: [], next: [], ...more } });
  const wait = (event = null) => ({ mem: m, wait: true, event });
  // A PR retargeted at another branch is no landing of the hand-over, merged or not.
  if (pr.base !== ctx.defaultBranch) return stop(LAND_EXIT.stopped, "base", `${n} is based on ${pr.base}, not ${ctx.defaultBranch}`, { next: [c.view, c.show] });
  if (pr.state === "merged") {
    // What merged is the hand-over only when its head is the one checked against the diff shown, or checks so now.
    if (pr.head !== m.verified) return { mem: m, verify: pr.head };
    return { mem: m, merged: pr.mergeCommit };
  }
  if (pr.state === "closed") return stop(LAND_EXIT.stopped, "closed", `${n} was closed without merging`, { next: [c.show] });
  let event = null;
  if (gate) {
    const from = Date.parse(m.handled ?? m.since);
    const fresh = gate.removals.filter((r) => Date.parse(r.at) > (Number.isFinite(from) ? from : -Infinity)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    for (const r of fresh) {
      m.handled = r.at;
      const code = codeOf(r.reason);
      // The queue records its own merge as a removal, sometimes before the PR reads merged: the next read says so.
      if (code === "merged") continue;
      m.queued = false;
      if (r.person && r.actor !== "github-merge-queue") return stop(LAND_EXIT.person, "held", `@${r.actor} took ${n} out of the merge queue${r.reason ? ` (${code})` : ""}; it waits for them`, { next: [{ ...c.again, why: "once they agree it may merge, follow it to merge again" }] });
      if (code !== CONFLICT_CODE) return stop(LAND_EXIT.stopped, "dropped", `the merge queue dropped ${n} (${code})`, { queueRuns: true, next: [c.again] });
      m.drops += 1;
      if (m.drops >= QUEUE_TRIES) return stop(LAND_EXIT.conflict, "conflict", `the merge queue dropped ${n} ${m.drops} times for a merge conflict on ${short(pr.head)}`, { next: [c.close, c.show] });
      m.dropBase = gate.baseOid;
      event = { event: "dropped", key: `drop:${r.at}`, reason: code, drops: m.drops, tries: QUEUE_TRIES };
    }
  }
  if (pr.head !== m.verified) return { mem: m, verify: pr.head, event };
  if (gate?.in) {
    m.queued = true;
    m.lost = 0;
    m.dropBase = null;
    return wait({ event: "in-queue", key: `in:${pr.head}:${gate.entry?.state}:${gate.entry?.position}`, position: gate.entry?.position ?? null, state: gate.entry?.state ?? null });
  }
  if (pr.draft) return stop(LAND_EXIT.person, "draft", `${n} is a draft, which never merges`, { next: [c.ready, c.again] });
  const updateTo = () => {
    m.updated = pr.head;
    m.updatedAt = nowMs;
    return { mem: m, write: "update", event: { event: "updating", key: `update:${pr.head}`, base: pr.base } };
  };
  // GitHub's update of the branch, asked once per head; no new head in LAND_UPDATE_MS is a conflict.
  const update = (why) => {
    if (m.updated !== pr.head) return updateTo();
    if (nowMs - m.updatedAt < LAND_UPDATE_MS) return wait(event);
    return stop(LAND_EXIT.conflict, "conflict", `${n} ${why} ${pr.base}, and GitHub did not update its branch in ${Math.round(LAND_UPDATE_MS / 60_000)} min`, { next: [c.close, c.show] });
  };
  if (pr.mergeable === false) return update("conflicts with");
  if (checks.failed.length) {
    return stop(LAND_EXIT.stopped, "red", `required check${checks.failed.length > 1 ? "s" : ""} failed on ${short(pr.head)}: ${checks.failed.map((f) => `${f.name} (${f.conclusion})`).join(", ")}`, { failed: checks.failed, next: [c.checks, { ...c.again, why: "once they are rerun green, follow it to merge again" }] });
  }
  if (!checks.done) {
    // A required check with no run, or one whose run never started, while no required check is in progress: after
    // CHECKS_APPEAR_MS with nothing running on the head, else LAND_MISSING_MS whatever else runs.
    const queued = checks.queued ?? [];
    const started = checks.pending.filter((name) => !queued.includes(name));
    const bound = checks.running.length ? LAND_MISSING_MS : CHECKS_APPEAR_MS;
    const stalled = [...checks.missing, ...queued];
    if (stalled.length && !started.length && nowMs - m.headAt >= bound) {
      return stop(LAND_EXIT.stopped, "red", `required check${stalled.length > 1 ? "s" : ""} ${stalled.join(", ")} never ${queued.length ? "started" : "reported"} on ${short(pr.head)} in ${Math.round((nowMs - m.headAt) / 60_000)} min${checks.running.length ? ` (still running or queued: ${checks.running.join(", ")})` : ", with nothing else running on it"}`, { failed: [...checks.missing.map((name) => ({ name, conclusion: "missing", url: null })), ...queued.map((name) => ({ name, conclusion: "never started", url: null }))], next: [c.checks, c.again] });
    }
    return wait(event ?? { event: "checks", key: `checks:${pr.head}:${checks.pending.join(",")}:${checks.missing.join(",")}:${checks.running.join(",")}`, pending: checks.pending, missing: checks.missing, running: checks.running });
  }
  // The read that first finds the checks green on this head: GitHub works out mergeable_state again only after it.
  if (m.greenHead !== pr.head) {
    m.greenHead = pr.head;
    m.greenPoll = m.poll;
  }
  if (!gate) return { mem: m, read: "gate", event };
  if (gate.review === "REVIEW_REQUIRED" || gate.review === "CHANGES_REQUESTED") {
    return stop(LAND_EXIT.person, "review", gate.review === "REVIEW_REQUIRED" ? `${n} needs an approving review from someone who can, before it merges` : `a review requested changes on ${n}`, { next: [c.view, { ...c.again, why: "once it is approved, follow it to merge again" }] });
  }
  if (m.queued) {
    // Enqueued, and neither in the queue nor out of it by any removal GitHub records yet: read again, a few times.
    m.lost += 1;
    if (m.lost < QUEUE_TRIES + 1) return wait(event);
    return stop(LAND_EXIT.stopped, "dropped", `${n} left the merge queue with no removal GitHub records`, { next: [c.view, c.again] });
  }
  if (m.dropBase) {
    if (pr.mergeable !== true) return wait(event);
    if (gate.baseOid === m.dropBase && gate.entries > 0) return wait(event ?? { event: "waiting", key: `wait:${m.dropBase}`, why: `clean against ${pr.base}; queued again once ${pr.base} moves past ${short(m.dropBase)} or the queue empties` });
    return { mem: m, write: "enqueue", event: { event: "requeued", key: `requeue:${gate.baseOid}:${m.drops}`, base: pr.base } };
  }
  if (gate.queue) return { mem: m, write: "enqueue", event: { event: "queued", key: `queue:${pr.head}` } };
  // No merge queue: the merge endpoint, only where GitHub's own rules let the PR merge (MERGES_CLEAN), never past them.
  if (pr.mergeableState === "behind") return update("is behind");
  // `blocked` is a rule's only on a PR read after the checks were first seen green: GitHub recomputes it lazily, so the
  // read that finds them green may still say blocked for checks that were running. Until then it waits.
  if (pr.mergeableState === "blocked" && m.poll <= m.greenPoll) return wait(event);
  if (pr.mergeableState === "blocked") return stop(LAND_EXIT.person, "blocked", `${n} is green and no review holds it, but GitHub reads it blocked: a rule of ${pr.base} (a code owner's review, signed commits, a deployment) still holds it`, { next: [c.view, { ...c.again, why: "once that rule is met, follow it to merge again" }] });
  if (!MERGES_CLEAN.has(pr.mergeableState)) return wait(event);
  return { mem: m, write: "merge", event: { event: "merging", key: `merge:${pr.head}` } };
}

/** Whether GitHub refused a request as asked (a 4xx, a GraphQL error), not failed to answer it. */
const refused = (e) => !transientError(e) && !e?.retry && Number.isInteger(e?.status) && (e.status === 0 ? !!e.body?.errors : e.status >= 400 && e.status < 500);

/**
 * The landing as steps (steps.mjs): `{read}` ("setup": `{names}`, the required checks; "pr", prFacts; "checks" of `sha` and `names`, checkFacts; "gate" of `base`, gateFacts;
 * "verify" of `head` at ref `ref` (the PR's refs/pull/<n>/head), headCarries; "scopes", the token's OAuth scopes or null; "queue-runs" since
 * `since` on `base`, mergeGroupRuns), `{write}` ("enqueue" or "merge" of `sha`, with `title` and `message`; "update";
 * "unlabel"), `{sleep: ms}` and `{say}`, a line (`{event, issue, pr, head, at, ...}`; the last adds `{outcome, reason,
 * failed, next, exit}`). `ctx`: `{issue, number, repoFull, again, show}`; `workflows`: the diff shown changes a workflow
 * file. Ends after `timeoutMs` (LAND_EXIT.timeout). Returns the exit code.
 */
export function* landSteps({ ctx, workflows = false, nowMs = githubNow, pollMs = LAND_POLL_MS, timeoutMs = Infinity }) {
  const started = nowMs();
  const at = () => new Date(nowMs()).toISOString();
  const c = landCommands(ctx);
  const n = `#${ctx.number}`;
  let m = landMemory(new Date(started).toISOString());
  let head = null;
  let last = null;
  const line = (e, more = {}) => ({ say: { event: e.event, issue: ctx.issue, pr: ctx.number, head, at: at(), ...Object.fromEntries(Object.entries(e).filter(([k]) => k !== "event" && k !== "key")), ...more } });
  function* say(e) {
    if (!e || e.key === m.said) return;
    m.said = e.key;
    last = e.event;
    yield line(e);
  }
  // A read whose failure changes nothing: null then.
  function* tryRead(step) {
    try {
      return yield step;
    } catch {
      return null;
    }
  }
  function* end(stop, base = null) {
    let { failed, next } = stop;
    if (stop.queueRuns) {
      const runs = yield* tryRead({ read: "queue-runs", base, since: m.enqueuedAt ?? m.since });
      const red = (runs || []).filter((r) => r.conclusion && r.conclusion !== "success");
      failed = red.map((r) => ({ name: `merge_group run ${r.id}`, conclusion: r.conclusion, url: `https://github.com/${ctx.repoFull}/actions/runs/${r.id}` }));
      if (red[0]) next = [{ why: "read the failed merge queue run's log", command: `gh run view ${red[0].id} --repo ${ctx.repoFull} --log-failed` }, ...next];
    }
    yield line({ event: "stopped" }, { outcome: stop.outcome, reason: stop.reason, failed, next, exit: stop.exit });
    return stop.exit;
  }
  const unread = (e) => ({ exit: LAND_EXIT.stopped, outcome: "unread", reason: `GitHub could not be read (${String(e?.message || e).slice(0, 200)})`, failed: [], next: [c.again] });
  // A failed read: GitHub's refusal, or a failure that is no network's or GitHub's own, stops it; the others are tried
  // again at the next read, LAND_READ_FAILS in a row at most. A write's count apart (`count`): the reads between its tries work.
  function* failedRead(e, count = "fails") {
    if (refused(e) || !(transientError(e) || e?.retry) || ++m[count] >= LAND_READ_FAILS) return unread(e);
    yield* say({ event: "read-failed", key: `${count}:${m[count]}`, error: String(e?.message || e).slice(0, 200), tries: m[count], of: LAND_READ_FAILS });
    return null;
  }
  let setup;
  try {
    setup = yield { read: "setup" };
  } catch (e) {
    return yield* end({ ...unread(e), reason: `GitHub's required checks could not be read (${String(e?.message || e).slice(0, 200)})` });
  }
  const { names } = setup;
  for (;;) {
    let d;
    let facts = null;
    m = { ...m, poll: m.poll + 1 };
    try {
      facts = { pr: yield { read: "pr" } };
      head = facts.pr.head;
      if (facts.pr.state === "open") facts.checks = yield { read: "checks", sha: head, names };
      // The queue and the review, a GraphQL read: only once the checks are green, or the PR was put in the queue.
      if (facts.pr.state === "open" && (m.queued || m.dropBase || facts.checks.green)) facts.gate = yield { read: "gate", base: facts.pr.base };
      for (;;) {
        d = landDecision(facts, m, { nowMs: nowMs(), ctx });
        m = d.mem;
        // A write's line is said once it lands.
        if (!d.write) yield* say(d.event);
        if (d.verify) {
          const v = yield { read: "verify", head: d.verify, ref: `refs/pull/${ctx.number}/head`, onto: facts.pr.state === "merged" ? facts.pr.mergeCommit : null };
          if (v.moved) {
            d = { wait: true };
            break;
          }
          if (!v.ok && facts.pr.state === "merged") return yield* end({ exit: LAND_EXIT.stopped, outcome: "moved", reason: `${n} merged, but ${v.why}; the ${HANDOVER_LABEL} label stays on #${ctx.issue}`, failed: [], next: [c.diff, { ...c.label, why: "once what merged is the hand-over shown, take the label off" }] });
          if (!v.ok) return yield* end({ exit: LAND_EXIT.stopped, outcome: "moved", reason: `${v.why}; it is not merged`, failed: [], next: [c.close, c.show] });
          m = { ...m, verified: d.verify, headAt: nowMs(), queued: false, lost: 0, drops: 0, dropBase: null, refusals: 0 };
          continue;
        }
        if (d.read === "gate") {
          facts.gate = yield { read: "gate", base: facts.pr.base };
          continue;
        }
        break;
      }
      m.fails = 0;
    } catch (e) {
      const stop = yield* failedRead(e);
      if (stop) return yield* end(stop);
      d = { wait: true };
    }
    if (d.merged !== undefined) {
      let label = true;
      try {
        yield { write: "unlabel" };
      } catch {
        label = false;
      }
      const firstRuns = ctx.added?.length ? yield { read: "first-runs", sha: d.merged } : null;
      yield line({ event: "merged" }, { merged: d.merged, label, ...(firstRuns ? { firstRuns } : {}), outcome: "merged", reason: null, failed: [], next: label ? [] : [c.label], exit: LAND_EXIT.merged });
      return LAND_EXIT.merged;
    }
    if (d.stop) return yield* end(d.stop, facts.pr.base);
    if (d.write) {
      try {
        if (d.write === "update") yield { write: "update" };
        else yield { write: d.write, sha: m.verified, title: `${facts.pr.title} (${n})`, message: facts.pr.body };
        m = { ...m, writeFails: 0, ...(d.write === "enqueue" ? { queued: true, lost: 0, dropBase: null, enqueuedAt: at() } : {}) };
        yield* say(d.event);
      } catch (e) {
        if (!refused(e)) {
          const stop = yield* failedRead(e, "writeFails");
          if (stop) return yield* end({ ...stop, reason: `GitHub gave no answer to ${d.write} ${n} (${String(e?.message || e).slice(0, 200)})` });
        } else if (d.write === "update") {
          return yield* end({ exit: LAND_EXIT.conflict, outcome: "conflict", reason: `${n} conflicts with ${facts.pr.base}, and GitHub refused to merge ${facts.pr.base} into its branch (HTTP ${e.status})`, failed: [], next: [c.close, c.show] });
        } else {
          if (workflows && m.scopes === undefined) m.scopes = yield* tryRead({ read: "scopes" });
          if (workflows && Array.isArray(m.scopes) && !m.scopes.some((x) => x === "workflow")) {
            return yield* end({ exit: LAND_EXIT.person, outcome: "scope", reason: `GitHub refused to ${d.write} ${n}, which changes a workflow file, for a gh login without the workflow scope (it has ${m.scopes.join(", ") || "none"})`, failed: [], next: [c.scope, c.again] });
          }
          m.refusals += 1;
          const status = e.status ? `HTTP ${e.status}` : `GraphQL ${[...new Set((e.body?.errors || []).map((x) => x?.type).filter(Boolean))].join(", ") || "error"}`;
          if (m.refusals >= LAND_REFUSALS) return yield* end({ exit: LAND_EXIT.stopped, outcome: "refused", reason: `GitHub refused to ${d.write} ${n} ${m.refusals} times (${status}: ${String(e.message).slice(0, 200)}), with nothing read explaining it`, failed: [], next: [c.view, c.again] });
          yield* say({ event: "refused", key: `refused:${d.write}:${m.refusals}`, what: d.write, status, tries: m.refusals, of: LAND_REFUSALS });
        }
      }
    }
    if (nowMs() - started >= timeoutMs) {
      return yield* end({ exit: LAND_EXIT.timeout, outcome: "timeout", reason: `${n} is not merged after ${Math.round(timeoutMs / 1000)} s${last ? ` (last: ${last})` : ""}`, failed: [], next: [c.again] });
    }
    yield { sleep: pollMs };
  }
}

/**
 * Whether the PR's head `head` (GitHub's tip of `ref`, a full ref name: refs/pull/<n>/head, there after a merge too)
 * changes, against its merge base with the default branch as fetched now, exactly what the diff shown (`shown`)
 * changes: that base's tree with the diff applied in a scratch index is the head's tree. GitHub's update of the branch
 * (a merge of the default branch into it) passes; anything else
 * pushed there does not. `{ok: true}`, `{ok: false, why}`, or `{moved: true}` when the branch is no longer at `head`.
 * `onto`: the merge commit of a PR that merged, whose first parent stands for the default branch. Nothing touches the
 * working tree, the index or HEAD. A failed fetch throws, to be tried again (`retry`).
 */
export async function headCarries({ dir, ref, head, defaultBranch, shown, onto = null, env = { ...process.env, GIT_TERMINAL_PROMPT: "0" } }) {
  const git = (args, o = {}) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { env: o.env ?? env, input: o.input, maxBytes: 64 * 1024 * 1024 });
  const fetch = async (spec) => {
    const r = await git(["fetch", "-q", "--no-tags", "origin", spec]);
    if (r.code !== 0) throw Object.assign(new Error(`git fetch failed: ${String(r.stderr).trim().split("\n").at(-1)?.slice(0, 200)}`), { retry: true });
  };
  await fetch(`+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`);
  await fetch(ref);
  if ((await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).stdout.trim() !== head) return { moved: true };
  // Merged: the base is where the merge went (its commit's first parent), which a merge commit's head is no ancestor of.
  const merged = await git(["merge-base", head, onto ? `${onto}^1` : `refs/remotes/origin/${defaultBranch}`]);
  const base = merged.stdout.trim();
  if (merged.code !== 0) return { ok: false, why: `${short(head)} shares no history with ${defaultBranch}` };
  const scratch = mkdtempSync(join(tmpdir(), "pendulum-land-"));
  try {
    const indexEnv = { ...env, GIT_INDEX_FILE: join(scratch, "land.index") };
    if ((await git(["read-tree", base], { env: indexEnv })).code !== 0 || (await git(["apply", "--cached", "-"], { env: indexEnv, input: shown })).code !== 0) return { ok: false, why: `the diff shown does not apply to ${short(head)}'s merge base with ${defaultBranch} (${short(base)}), so ${short(head)} is not the hand-over shown` };
    const tree = await git(["write-tree"], { env: indexEnv });
    const headTree = await git(["rev-parse", "--verify", `${head}^{tree}`]);
    if (tree.code !== 0 || headTree.code !== 0 || tree.stdout.trim() !== headTree.stdout.trim()) return { ok: false, why: `${short(head)} changes something other than the diff shown against ${defaultBranch} (${short(base)}): someone else pushed to the branch, or the hand-over shown here since is another` };
    return { ok: true };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Follow the hand-over's pull request `number` on `repo` to its merge (landSteps), as the gh login whose `token` is
 * given, from clone `dir` (headCarries, against `defaultBranch` and the diff `shown`). `emit(line)` gets each line as it
 * comes. `again` and `show` are the commands a stop names to rerun it or show the hand-over. Returns the exit code
 * (LAND_EXIT).
 */
export async function landPr({ repo, issue, number, dir, defaultBranch, shown, token, emit, again, show, timeoutMs = Infinity, pollMs = LAND_POLL_MS, env, sleep = pause }) {
  const opts = { token };
  // Conditional reads of the PR and its head's checks: an unchanged page answers 304, outside the rate limit.
  const cache = new Map();
  const ctx = { issue, number, repoFull: repo.full, defaultBranch, again, show, added: addedWorkflows(shown) };
  const workflows = patchFiles(shown).some((p) => p.startsWith(WORKFLOWS_DIR));
  const perform = async (s) => {
    if (s.say) return emit(s.say);
    if (s.sleep !== undefined) return sleep(s.sleep);
    switch (s.read ?? s.write) {
      case "setup": {
        return { names: await requiredChecks(repo, opts) };
      }
      case "pr":
        return prFacts(await getPr(repo, number, { ...opts, cache }));
      case "checks": {
        const [runs, statuses] = await Promise.all([checkRuns(repo, s.sha, { ...opts, cache }), commitStatuses(repo, s.sha, { ...opts, cache })]);
        return checkFacts(s.names, runs, statuses);
      }
      case "gate":
        return gateFacts(await graphql(GATE_QUERY, { owner: repo.owner, name: repo.name, n: Number(number), ref: `refs/heads/${s.base}`, branch: s.base }, opts));
      case "verify":
        return headCarries({ dir, ref: s.ref, head: s.head, defaultBranch, shown, onto: s.onto, env });
      case "scopes":
        return tokenScopes(opts);
      case "queue-runs":
        return mergeGroupRuns(repo, number, s.base, s.since, opts);
      case "enqueue":
      case "merge":
        return mergeVerified(repo, number, s.sha, { queue: s.write === "enqueue", title: s.title, message: s.message }, opts);
      case "update":
        return updatePrBranch(repo, number, opts);
      case "first-runs":
        return firstRuns(repo, ctx.added, s.sha, opts);
      case "unlabel":
        return removeLabel(repo, issue, HANDOVER_LABEL, opts);
      default:
        throw new Error(`no such landing step: ${JSON.stringify(s)}`);
    }
  };
  return drive(landSteps({ ctx, workflows, pollMs, timeoutMs }), perform);
}

/**
 * The first run on commit `sha` of each workflow a hand-over added (`added`, handover.mjs addedWorkflows), read once as
 * GitHub has it now, nothing waited for (#1580): [{workflow, run: {url, status, conclusion} or null for none yet}],
 * `unread: true` on one GitHub did not answer for. A workflow GitHub does not know yet (404) has none.
 */
export function firstRuns(repo, added, sha, opts) {
  return Promise.all(added.map(async (workflow) => {
    try {
      const run = (await rest(`repos/${repo.full}/actions/workflows/${encodeURIComponent(workflow.split("/").at(-1))}/runs?head_sha=${sha}`, { ...opts, noRateWait: true, deadlineAt: Date.now() }))?.workflow_runs?.at(-1);
      return { workflow, run: run ? { url: run.html_url, status: run.status, conclusion: run.conclusion ?? null } : null };
    } catch (e) {
      return { workflow, run: null, ...(e?.status === 404 ? {} : { unread: true }) };
    }
  }));
}

/** firstRuns' answers on commit `sha` for a person, each on a line of its own with the way to look again; "" for none added. */
export const firstRunsText = (runs, sha) =>
  (runs ?? []).map(({ workflow, run, unread }) => `\n  ${workflow}: ${run?.status === "completed" ? `its first run ended: ${run.conclusion} (${run.url})` : run ? `its first run is ${run.status}: ${run.url}` : `${unread ? "its first run could not be read" : `no run on ${short(sha)} yet`}; look with: gh run list --workflow ${workflow.split("/").at(-1)} --commit ${sha}`}`).join("");

/** A landing line (landSteps' `say`) as one line of text for a person. */
export function landLine(e) {
  const n = `#${e.pr}`;
  const on = short(e.head);
  switch (e.event) {
    case "checks":
      return `${n}: checks running on ${on} (${[e.pending.length ? `pending: ${e.pending.join(", ")}` : "", e.missing.length ? `not reported yet: ${e.missing.join(", ")}` : ""].filter(Boolean).join("; ")})`;
    case "queued":
      return `${n}: checks green on ${on}; queued`;
    case "merging":
      return `${n}: checks green on ${on}; merging it`;
    case "in-queue":
      return `${n}: in the merge queue on ${on}${e.position ? `, position ${e.position}` : ""}${e.state ? ` (${e.state})` : ""}`;
    case "dropped":
      return `${n}: the merge queue dropped it for a merge conflict (${e.drops} of ${e.tries}); it goes back in once it merges cleanly`;
    case "waiting":
      return `${n}: ${e.why}`;
    case "requeued":
      return `${n}: clean against ${e.base}; queued again`;
    case "updating":
      return `${n}: conflicts with ${e.base}; GitHub merges ${e.base} into its branch, and the checks run again`;
    case "refused":
      return `${n}: GitHub refused the ${e.what} (${e.status}, ${e.tries} of ${e.of}); asking again at the next read`;
    case "read-failed":
      return `${n}: GitHub could not be read (${e.error}); reading again`;
    case "merged":
      return `${n} merged as ${short(e.merged)}; ${e.label ? `label off #${e.issue}` : `the label is still on #${e.issue}: ${e.next[0].command}`}${firstRunsText(e.firstRuns, e.merged)}`;
    case "stopped":
      return [`${n}: stopped: ${e.reason}`, ...e.failed.filter((f) => f.url).map((f) => `  failed: ${f.name} ${f.url}`), ...e.next.map((x) => `  next: ${x.command}   (${x.why})`)].join("\n");
    default:
      return `${n}: ${e.event}`;
  }
}

/** The number of the pull request GitHub's web URL `url` names (`https://github.com/o/r/pull/58`), else null. */
export function prNumberOf(url) {
  let parts;
  try {
    parts = new URL(String(url)).pathname.split("/").filter(Boolean);
  } catch {
    return null;
  }
  const n = Number(parts.at(-1));
  return parts.length === 4 && parts[2] === "pull" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * What `pendulum handover --push` writes on stdout as it starts following PR `number` (`url`): with `json`, the line
 * `{event: "opened"|"following", issue, pr, head, at, url}` (`already`: an open PR a rerun follows); else the URL.
 */
export const openedOut = ({ issue, number, url, already, json, at }) => `${json ? JSON.stringify({ event: already ? "following" : "opened", issue, pr: number, head: null, at, url }) : url}\n`;
