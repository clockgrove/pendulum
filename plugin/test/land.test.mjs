// `pendulum handover <issue> --push` follows the hand-over's PR to merged (lib/land.mjs): the landing's decisions over
// GitHub's facts given as plain values (landDecision, landSteps driven step by step: no GitHub, fake or real), and the
// head check (headCarries) on real git.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHECKS_APPEAR_MS, GitHubError } from "../scripts/lib/github.mjs";
import { LAND_EXIT, LAND_MISSING_MS, LAND_READ_FAILS, LAND_REFUSALS, LAND_UPDATE_MS, checkFacts, gateFacts, headCarries, landDecision, landLine, landMemory, landSteps, openedOut, prFacts, prNumberOf } from "../scripts/lib/land.mjs";
import { handoverRequest, parseArgs } from "../scripts/local.mjs";
import { repoAtOrigin, saveLocalToken } from "../scripts/lib/local.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const MAIN1 = "1".repeat(40);
const MAIN2 = "2".repeat(40);
const T0 = Date.parse("2026-12-15T10:00:00Z");
const ctx = { issue: 12, number: 58, repoFull: "acme/app", defaultBranch: "main", again: "pendulum handover 12 --push --repo acme/app", show: "pendulum handover 12 --repo acme/app" };
const pr = (o = {}) => ({ state: "open", draft: false, head: A, headRef: "pendulum-handover/12", base: "main", mergeable: true, mergeableState: "clean", mergeCommit: null, url: "https://github.com/acme/app/pull/58", title: "#12: the change Pendulum handed over", body: "Refs #12", ...o });
const green = { done: true, green: true, missing: [], pending: [], failed: [], running: [] };
const gate = (o = {}) => ({ queue: true, in: false, entry: null, entries: 0, baseOid: MAIN1, review: null, removals: [], ...o });
const mem = (o = {}) => ({ ...landMemory(new Date(T0).toISOString()), verified: A, headAt: T0, ...o });
const decide = (facts, m = mem(), { nowMs = T0 + 60_000 } = {}) => landDecision({ pr: pr(), checks: green, ...facts }, m, { nowMs, ctx });
const at = (min) => new Date(T0 + min * 60_000).toISOString();
const commands = (stop) => stop.next.map((x) => x.command);

test("land: merged and closed end it; a head not yet checked against the diff shown is checked first", () => {
  assert.deepEqual(decide({ pr: pr({ state: "merged", mergeCommit: B }) }).merged, B);
  const closed = decide({ pr: pr({ state: "closed" }) }).stop;
  assert.equal(closed.exit, LAND_EXIT.stopped);
  assert.equal(closed.outcome, "closed");
  assert.deepEqual(commands(closed), [ctx.show]);
  assert.equal(decide({ pr: pr({ head: B }) }).verify, B);
});

test("land: checks are waited for, never enqueued over; a red one stops it with the checks command; one that never reports stops it after CHECKS_APPEAR_MS", () => {
  const pending = decide({ checks: { done: false, green: false, missing: ["deps"], pending: ["quality"], failed: [], running: ["quality"] } });
  assert.equal(pending.wait, true);
  assert.equal(pending.write, undefined, "no enqueue while a required check runs");
  assert.deepEqual([pending.event.event, pending.event.pending, pending.event.missing], ["checks", ["quality"], ["deps"]]);
  const red = decide({ checks: { done: false, green: false, missing: [], pending: ["deps"], failed: [{ name: "quality", conclusion: "failure", url: "https://github.com/acme/app/runs/9" }], running: ["deps"] } }).stop;
  assert.equal(red.exit, LAND_EXIT.stopped);
  assert.equal(red.outcome, "red");
  assert.deepEqual(red.failed, [{ name: "quality", conclusion: "failure", url: "https://github.com/acme/app/runs/9" }]);
  assert.deepEqual(commands(red), ["gh pr checks 58 --repo acme/app", ctx.again]);
  const missing = { done: false, green: false, missing: ["quality"], pending: [], failed: [], running: [] };
  assert.equal(decide({ checks: missing }, mem(), { nowMs: T0 + CHECKS_APPEAR_MS - 1 }).wait, true);
  assert.equal(decide({ checks: { ...missing, running: ["lint"] } }, mem(), { nowMs: T0 + CHECKS_APPEAR_MS }).wait, true, "a run still going on the head may still report it");
  // A non-required run stuck queued holds it no longer than LAND_MISSING_MS.
  const stuck = decide({ checks: { ...missing, running: ["lint"] } }, mem(), { nowMs: T0 + LAND_MISSING_MS }).stop;
  // A required check whose run never started (queued) is bounded the same way; one in progress is waited for.
  const queued = { done: false, green: false, missing: [], pending: ["quality"], failed: [], running: ["quality"], queued: ["quality"] };
  assert.equal(decide({ checks: queued }, mem(), { nowMs: T0 + LAND_MISSING_MS - 1 }).wait, true);
  const unstarted = decide({ checks: queued }, mem(), { nowMs: T0 + LAND_MISSING_MS }).stop;
  assert.deepEqual([unstarted.exit, unstarted.outcome, unstarted.failed], [LAND_EXIT.stopped, "red", [{ name: "quality", conclusion: "never started", url: null }]]);
  assert.equal(decide({ checks: { ...queued, queued: [] } }, mem(), { nowMs: T0 + 3 * LAND_MISSING_MS }).wait, true, "a long run in progress is no stall");
  assert.deepEqual([stuck.exit, stuck.outcome, stuck.failed], [LAND_EXIT.stopped, "red", [{ name: "quality", conclusion: "missing", url: null }]]);
  // The progress line is said again whenever the set of runs still going changes.
  const key = (running) => decide({ checks: { ...missing, running } }).event.key;
  assert.notEqual(key(["lint"]), key(["lint", "e2e"]));
  assert.deepEqual(decide({ checks: { ...missing, running: ["lint"] } }).event.running, ["lint"]);
  const never = decide({ checks: missing }, mem(), { nowMs: T0 + CHECKS_APPEAR_MS }).stop;
  assert.equal(never.exit, LAND_EXIT.stopped);
  assert.deepEqual([never.outcome, never.failed], ["red", [{ name: "quality", conclusion: "missing", url: null }]]);
});

test("land: green checks read the queue and review first; a required review waits for a person; then exactly the head is enqueued, or merged where there is no queue", () => {
  assert.equal(decide({}).read, "gate");
  const review = decide({ gate: gate({ review: "REVIEW_REQUIRED" }) }).stop;
  assert.equal(review.exit, LAND_EXIT.person);
  assert.equal(review.outcome, "review");
  assert.deepEqual(commands(review), ["gh pr view 58 --repo acme/app", ctx.again]);
  assert.equal(decide({ gate: gate({ review: "CHANGES_REQUESTED" }) }).stop.exit, LAND_EXIT.person);
  const q = decide({ gate: gate({ review: "APPROVED" }) });
  assert.equal(q.write, "enqueue");
  assert.equal(q.event.event, "queued");
  assert.equal(decide({ gate: gate({ queue: false }) }).write, "merge");
  const inQueue = decide({ gate: gate({ in: true, entry: { state: "AWAITING_CHECKS", position: 2 } }) }, mem({ queued: true }));
  assert.equal(inQueue.wait, true);
  assert.deepEqual([inQueue.event.event, inQueue.event.position, inQueue.event.state], ["in-queue", 2, "AWAITING_CHECKS"]);
  const draft = decide({ pr: pr({ draft: true }) }).stop;
  assert.equal(draft.exit, LAND_EXIT.person);
  assert.deepEqual(commands(draft), ["gh pr ready 58 --repo acme/app", ctx.again]);
});

test("land: the queue's removals by GitHub's code: a conflict while it merges cleanly goes back in once the base moved or the queue emptied, within QUEUE_TRIES; any other drop, or a person's removal, stops it", () => {
  const drop = (o = {}) => ({ at: at(5), reason: "MERGE_CONFLICT", actor: "github-merge-queue", person: false, ...o });
  const queued = mem({ queued: true });
  // Dropped, the base as it was and a PR still ahead: it waits.
  const first = decide({ gate: gate({ removals: [drop()], entries: 1 }) }, queued);
  assert.equal(first.wait, true);
  assert.deepEqual([first.mem.drops, first.mem.dropBase, first.mem.queued, first.mem.handled], [1, MAIN1, false, at(5)]);
  assert.equal(first.event.event, "dropped");
  // Read again: the same removal is not counted twice; still waiting on the base.
  const still = decide({ gate: gate({ removals: [drop()], entries: 1 }) }, first.mem);
  assert.equal(still.wait, true);
  assert.equal(still.mem.drops, 1);
  assert.equal(still.event.event, "waiting");
  // GitHub has not worked out whether it merges: no enqueue.
  assert.equal(decide({ pr: pr({ mergeable: null }), gate: gate({ removals: [drop()], entries: 1 }) }, first.mem).wait, true);
  // The base moved, or the queue emptied: in again.
  assert.equal(decide({ gate: gate({ removals: [drop()], entries: 1, baseOid: MAIN2 }) }, first.mem).write, "enqueue");
  const empty = decide({ gate: gate({ removals: [drop()], entries: 0 }) }, first.mem);
  assert.deepEqual([empty.write, empty.event.event], ["enqueue", "requeued"]);
  // A second conflict drop on the same head: a conflict, exit 2.
  const second = decide({ gate: gate({ removals: [drop(), drop({ at: at(9) })] }) }, { ...first.mem, queued: true, dropBase: null }).stop;
  assert.equal(second.exit, LAND_EXIT.conflict);
  assert.equal(second.outcome, "conflict");
  assert.deepEqual(commands(second), ["gh pr close 58 --repo acme/app --delete-branch", ctx.show]);
  // Any other code: dropped, exit 1, its queue runs read for `failed`.
  const failed = decide({ gate: gate({ removals: [drop({ reason: "FAILED_CHECKS" })] }) }, queued).stop;
  assert.deepEqual([failed.exit, failed.outcome, failed.queueRuns], [LAND_EXIT.stopped, "dropped", true]);
  // A person took it out: theirs to decide, exit 4.
  const held = decide({ gate: gate({ removals: [drop({ reason: null, actor: "kirk", person: true })] }) }, queued).stop;
  assert.deepEqual([held.exit, held.outcome], [LAND_EXIT.person, "held"]);
  // A removal before this run started is an earlier run's; the queue's own record of its merge is no drop.
  assert.equal(decide({ gate: gate({ removals: [drop({ at: at(-5), reason: "FAILED_CHECKS" })] }) }).write, "enqueue");
  assert.equal(decide({ gate: gate({ in: false, removals: [drop({ reason: "MERGED" })] }) }, queued).wait, true);
});

test("land: a conflicting PR has GitHub update its branch once per head, and stops with a conflict if no new head comes", () => {
  const conflicting = decide({ pr: pr({ mergeable: false, mergeableState: "dirty" }) });
  assert.deepEqual([conflicting.write, conflicting.mem.updated], ["update", A]);
  assert.equal(decide({ pr: pr({ mergeable: false }) }, conflicting.mem, { nowMs: T0 + 60_000 + LAND_UPDATE_MS - 1 }).wait, true);
  const stuck = decide({ pr: pr({ mergeable: false }) }, conflicting.mem, { nowMs: T0 + 60_000 + LAND_UPDATE_MS }).stop;
  assert.equal(stuck.exit, LAND_EXIT.conflict);
});

test("land: with no merge queue the merge endpoint is asked only where GitHub's own rules let the PR merge: behind is updated first, blocked waits for a person, never an admin's bypass", () => {
  const noQueue = (o) => decide({ pr: pr(o), gate: gate({ queue: false }) });
  for (const state of ["clean", "unstable", "has_hooks"]) assert.equal(noQueue({ mergeableState: state }).write, "merge", state);
  const behind = noQueue({ mergeableState: "behind" });
  assert.deepEqual([behind.write, behind.mem.updated], ["update", A], "updated before any merge is tried");
  // The read that first finds the checks green may still say blocked (GitHub recomputes it lazily): it waits.
  const first = noQueue({ mergeableState: "blocked" });
  assert.deepEqual([first.wait, first.stop, first.mem.greenHead, first.mem.greenPoll], [true, undefined, A, 0]);
  // Still blocked on a later read: a rule holds it.
  const blocked = decide({ pr: pr({ mergeableState: "blocked" }), gate: gate({ queue: false }) }, { ...first.mem, poll: 1 }).stop;
  assert.deepEqual([blocked.exit, blocked.outcome], [LAND_EXIT.person, "blocked"]);
  assert.deepEqual(commands(blocked), ["gh pr view 58 --repo acme/app", ctx.again]);
  for (const state of ["unknown", null]) assert.equal(noQueue({ mergeableState: state }).wait, true, String(state));
  // A queue, whether a ruleset or branch protection set it (GitHub's mergeQueue on the branch): enqueued, blocked or not.
  assert.equal(decide({ pr: pr({ mergeableState: "blocked" }), gate: gate() }).write, "enqueue");
});

test("land: with no merge queue, a first green read that says blocked waits for GitHub's recompute: clean on the next read merges, still blocked stops with exit 4", () => {
  const run = (later) => {
    let poll = 0;
    return drive({}, (s) => {
      if (s.sleep) return void (poll += 1);
      if (s.say || s.write === "unlabel") return;
      if (s.read === "setup") return { names: ["quality"] };
      if (s.read === "pr") return pr({ mergeableState: poll === 0 ? "blocked" : later, ...(poll > 1 ? { state: "merged", mergeCommit: B } : {}) });
      if (s.read === "checks") return green;
      if (s.read === "verify") return { ok: true };
      if (s.read === "gate") return gate({ queue: false });
      if (s.write === "merge") return;
    });
  };
  const clean = run("clean");
  assert.equal(clean.exit, LAND_EXIT.merged);
  assert.equal(clean.steps.filter((s) => s.write === "merge").length, 1);
  const held = run("blocked");
  assert.deepEqual([held.exit, held.said.at(-1).outcome], [LAND_EXIT.person, "blocked"]);
  assert.equal(held.steps.filter((s) => s.read === "pr").length, 2, "stopped on the second read, not the first");
});

test("land: a PR not on the default branch never lands, merged or not; a merged head nobody checked is checked against the diff shown first", () => {
  for (const state of ["open", "merged"]) {
    const off = decide({ pr: pr({ state, base: "release", mergeCommit: B }) }).stop;
    assert.deepEqual([off.exit, off.outcome], [LAND_EXIT.stopped, "base"], state);
  }
  assert.equal(decide({ pr: pr({ state: "merged", head: B, mergeCommit: MAIN2 }) }).verify, B);
  const steps = (verify) =>
    drive({}, (s) => {
      if (s.sleep || s.say || s.write) return;
      if (s.read === "setup") return { names: [] };
      if (s.read === "pr") return pr({ state: "merged", head: B, mergeCommit: MAIN2 });
      if (s.read === "verify") return verify(s);
    });
  const bad = steps(() => ({ ok: false, why: "bbbbbbb changes something other than the diff shown" }));
  assert.equal(bad.exit, LAND_EXIT.stopped);
  assert.equal(bad.steps.some((s) => s.write === "unlabel"), false, "the label stays on");
  assert.deepEqual(bad.said.at(-1).next.map((x) => x.command), ["gh pr diff 58 --repo acme/app", "gh issue edit 12 --repo acme/app --remove-label pendulum:handover"]);
  const good = steps((s) => (assert.deepEqual([s.head, s.ref, s.onto], [B, "refs/pull/58/head", MAIN2]), { ok: true }));
  assert.equal(good.exit, LAND_EXIT.merged);
  assert.equal(good.steps.some((s) => s.write === "unlabel"), true);
});

test("land: the PR's URL goes on stdout as it is followed, on a first push and a rerun alike; its number comes from that URL", () => {
  const url = "https://github.com/acme/app/pull/58";
  assert.equal(prNumberOf(url), 58);
  for (const bad of ["https://github.com/acme/app/issues/58", "https://github.com/acme/app/pull/x", "not a url", undefined]) assert.equal(prNumberOf(bad), null, String(bad));
  for (const already of [false, true]) {
    assert.equal(openedOut({ issue: 12, number: 58, url, already, json: false, at: at(0) }), `${url}\n`);
    assert.deepEqual(JSON.parse(openedOut({ issue: 12, number: 58, url, already, json: true, at: at(0) })), { event: already ? "following" : "opened", issue: 12, pr: 58, head: null, at: at(0), url });
  }
});

/** Drive landSteps with `answer(step)` (a value, or a thrown error): every step it yields, and its exit code. */
function drive(args, answer) {
  const steps = [];
  const gen = landSteps({ ctx, pollMs: 30_000, ...args });
  let r = gen.next();
  while (!r.done) {
    steps.push(r.value);
    let value;
    let error = null;
    try {
      value = answer(r.value, steps);
    } catch (e) {
      error = e;
    }
    r = error ? gen.throw(error) : gen.next(value);
  }
  return { steps, exit: r.value, said: steps.filter((s) => s.say).map((s) => s.say) };
}

/** A clock that moves 30 s at each sleep. */
const clock = () => {
  let now = T0;
  return { nowMs: () => now, tick: () => (now += 30_000) };
};

test("land: steps from push to merged, one line per step; merged takes the label off", () => {
  const c = clock();
  let tick = 0;
  const { steps, exit, said } = drive({ nowMs: c.nowMs }, (s) => {
    if (s.sleep) return (c.tick(), tick++);
    if (s.say) return;
    if (s.read === "setup") return { names: ["quality"] };
    if (s.read === "pr") return pr(tick >= 3 ? { state: "merged", mergeCommit: B } : {});
    if (s.read === "checks") return tick === 0 ? { done: false, green: false, missing: [], pending: ["quality"], failed: [], running: ["quality"] } : green;
    if (s.read === "verify") return { ok: true };
    if (s.read === "gate") return gate(tick === 2 ? { in: true, entry: { state: "QUEUED", position: 1 } } : {});
    if (s.write) return;
    throw new Error(`unexpected ${JSON.stringify(s)}`);
  });
  assert.equal(exit, LAND_EXIT.merged);
  assert.deepEqual(steps.filter((s) => s.write).map((s) => s.write), ["enqueue", "unlabel"]);
  assert.equal(steps.find((s) => s.write === "enqueue").sha, A, "exactly the head checked");
  assert.equal(steps.filter((s) => s.read === "verify").length, 1);
  assert.deepEqual(said.map((e) => e.event), ["checks", "queued", "in-queue", "merged"]);
  for (const e of said) assert.deepEqual([e.issue, e.pr, typeof e.at], [12, 58, "string"]);
  assert.deepEqual(said.at(-1), { event: "merged", issue: 12, pr: 58, head: A, at: said.at(-1).at, merged: B, label: true, outcome: "merged", reason: null, failed: [], next: [], exit: 0 });
  assert.equal(landLine({ ...said[1], pr: 58 }), "#58: checks green on aaaaaaa; queued");
  assert.equal(landLine(said.at(-1)), "#58 merged as bbbbbbb; label off #12");
  assert.equal(landLine(said[0]), "#58: checks running on aaaaaaa (pending: quality)");
});

test("land: a refused merge of a workflow change by a gh login without the workflow scope waits for a person (exit 4); other refusals are asked again, LAND_REFUSALS at most", () => {
  const refusal = new GitHubError("graphql: refused", 0, { errors: [{ type: "FORBIDDEN", message: "anything" }] });
  const base = (s, extra) => {
    if (s.sleep || s.say || s.write === "unlabel") return;
    if (s.read === "setup") return { names: [] };
    if (s.read === "pr") return pr();
    if (s.read === "checks") return green;
    if (s.read === "verify") return { ok: true };
    if (s.read === "gate") return gate();
    return extra(s);
  };
  const scope = drive({ workflows: true }, (s) =>
    base(s, (x) => {
      if (x.write === "enqueue") throw refusal;
      if (x.read === "scopes") return ["repo", "read:org"];
    }),
  );
  assert.equal(scope.exit, LAND_EXIT.person);
  const last = scope.said.at(-1);
  assert.deepEqual([last.event, last.outcome, last.exit], ["stopped", "scope", 4]);
  assert.deepEqual(last.next.map((x) => x.command), ["gh auth refresh -h github.com -s workflow", ctx.again]);
  assert.equal(scope.said.some((e) => e.event === "queued"), false, "a refused enqueue is never said as queued");
  // The scope is there (or the token has none to read), or the change touches no workflow: asked again, then stopped.
  for (const args of [{ workflows: true, scopes: ["repo", "workflow"] }, { workflows: true, scopes: null }, { workflows: false }]) {
    const r = drive({ workflows: args.workflows }, (s) =>
      base(s, (x) => {
        if (x.write === "enqueue") throw refusal;
        if (x.read === "scopes") return args.scopes;
      }),
    );
    assert.equal(r.exit, LAND_EXIT.stopped);
    assert.equal(r.steps.filter((s) => s.write === "enqueue").length, LAND_REFUSALS);
    assert.equal(r.steps.filter((s) => s.read === "scopes").length, args.workflows ? 1 : 0);
    assert.deepEqual(r.said.map((e) => e.event), ["refused", "refused", "stopped"]);
    assert.deepEqual([r.said.at(-1).outcome, r.said.at(-1).exit], ["refused", 1]);
  }
  // #1836: GitHub fails at the enqueue every time, while each read between works.
  const down = drive({}, (s) =>
    base(s, () => {
      throw new GitHubError("graphql: failed", 500, "");
    }),
  );
  assert.deepEqual([down.exit, down.said.at(-1).outcome, down.steps.filter((s) => s.write === "enqueue").length], [LAND_EXIT.stopped, "unread", LAND_READ_FAILS]);
  // GitHub refuses to update a conflicting branch: a conflict.
  const dirty = drive({}, (s) => {
    if (s.read === "pr") return pr({ mergeable: false, mergeableState: "dirty" });
    return base(s, (x) => {
      if (x.write === "update") throw new GitHubError("PUT update-branch failed (422)", 422, "{}");
    });
  });
  assert.equal(dirty.exit, LAND_EXIT.conflict);
  assert.equal(dirty.said.at(-1).outcome, "conflict");
});

test("land: --timeout ends it with exit 3 and the rerun; GitHub's transient failures are read again, LAND_READ_FAILS in a row at most; a head nobody showed stops it", () => {
  const c = clock();
  const slow = drive({ nowMs: c.nowMs, timeoutMs: 90_000 }, (s) => {
    if (s.sleep) return c.tick();
    if (s.say) return;
    if (s.read === "setup") return { names: ["quality"] };
    if (s.read === "pr") return pr();
    if (s.read === "checks") return { done: false, green: false, missing: [], pending: ["quality"], failed: [], running: ["quality"] };
    if (s.read === "verify") return { ok: true };
  });
  assert.equal(slow.exit, LAND_EXIT.timeout);
  const last = slow.said.at(-1);
  assert.deepEqual([last.outcome, last.exit], ["timeout", 3]);
  assert.deepEqual(last.next.map((x) => x.command), [ctx.again]);
  // GitHub's 502 twice, then an answer: it goes on.
  let fails = 0;
  let merged = false;
  const flaky = drive({}, (s) => {
    if (s.sleep || s.say || s.write === "unlabel") return;
    if (s.write === "merge") return void (merged = true);
    if (s.read === "setup") return { names: [] };
    if (s.read === "pr") {
      if (fails < 2) {
        fails += 1;
        throw new GitHubError("GET pulls/58 failed (502)", 502, "");
      }
      return pr(merged ? { state: "merged", mergeCommit: B } : {});
    }
    if (s.read === "checks") return green;
    if (s.read === "verify") return { ok: true };
    if (s.read === "gate") return gate({ queue: false });
  });
  assert.equal(flaky.exit, LAND_EXIT.merged);
  assert.deepEqual(flaky.said.filter((e) => e.event === "read-failed").map((e) => e.tries), [1, 2]);
  const down = drive({}, (s) => {
    if (s.sleep || s.say) return;
    if (s.read === "setup") return { names: [] };
    throw new GitHubError("GET pulls/58 failed (503)", 503, "");
  });
  assert.equal(down.exit, LAND_EXIT.stopped);
  assert.equal(down.steps.filter((s) => s.read === "pr").length, LAND_READ_FAILS);
  // A 404 is no outage: it stops at once.
  const gone = drive({}, (s) => {
    if (s.sleep || s.say) return;
    if (s.read === "setup") return { names: [] };
    throw new GitHubError("GET pulls/58 failed (404)", 404, "");
  });
  assert.equal(gone.steps.filter((s) => s.read === "pr").length, 1);
  // Someone else pushed: never merged.
  const pushed = drive({}, (s) => {
    if (s.sleep || s.say) return;
    if (s.read === "setup") return { names: [] };
    if (s.read === "pr") return pr({ head: B });
    if (s.read === "checks") return green;
    if (s.read === "gate") return gate();
    if (s.read === "verify") return { ok: false, why: "bbbbbbb changes something other than the diff shown against main (1111111): someone else pushed to the branch" };
  });
  assert.equal(pushed.exit, LAND_EXIT.stopped);
  assert.equal(pushed.steps.some((s) => s.write), false);
  assert.deepEqual([pushed.said.at(-1).outcome, pushed.said.at(-1).head], ["moved", B]);
});

test("land: a queue drop for red checks names the queue's failed run and its log command", () => {
  let tick = 0;
  const r = drive({}, (s) => {
    if (s.sleep) return tick++;
    if (s.say || s.write) return;
    if (s.read === "setup") return { names: [] };
    if (s.read === "pr") return pr();
    if (s.read === "checks") return green;
    if (s.read === "verify") return { ok: true };
    if (s.read === "gate") return gate(tick ? { removals: [{ at: new Date(Date.now() + 60_000).toISOString(), reason: "FAILED_CHECKS", actor: "github-merge-queue", person: false }] } : {});
    if (s.read === "queue-runs") return [{ id: 77, sha: B, at: null, status: "completed", conclusion: "failure" }];
  });
  assert.equal(r.exit, LAND_EXIT.stopped);
  const last = r.said.at(-1);
  assert.deepEqual(last.failed, [{ name: "merge_group run 77", conclusion: "failure", url: "https://github.com/acme/app/actions/runs/77" }]);
  assert.deepEqual(last.next.map((x) => x.command), ["gh run view 77 --repo acme/app --log-failed", ctx.again]);
  assert.equal(landLine(last), ["#58: stopped: the merge queue dropped #58 (failed_checks)", "  failed: merge_group run 77 https://github.com/acme/app/actions/runs/77", "  next: gh run view 77 --repo acme/app --log-failed   (read the failed merge queue run's log)", `  next: ${ctx.again}   (follow it to merge again)`].join("\n"));
});

test("land: GitHub's answers as the landing reads them", () => {
  assert.deepEqual(prFacts({ state: "closed", merged: true, merge_commit_sha: B, head: { sha: A, ref: "pendulum-handover/12" }, base: { ref: "main" }, mergeable: null, html_url: "u", draft: false }), { state: "merged", draft: false, head: A, headRef: "pendulum-handover/12", base: "main", mergeable: null, mergeableState: null, mergeCommit: B, url: "u", title: "", body: "" });
  assert.equal(prFacts({ state: "closed", merged: false }).state, "closed");
  const runs = [
    { id: 1, name: "quality", status: "completed", conclusion: "failure", started_at: "2026-12-15T10:00:00Z", html_url: "https://github.com/acme/app/runs/1" },
    { id: 2, name: "quality", status: "completed", conclusion: "success", started_at: "2026-12-15T10:05:00Z", html_url: "https://github.com/acme/app/runs/2" },
    { id: 3, name: "lint", status: "in_progress", conclusion: null, started_at: "2026-12-15T10:05:00Z" },
  ];
  assert.deepEqual(checkFacts(["quality", "deploy/preview"], runs, [{ context: "deploy/preview", id: 5, state: "failure", target_url: "https://ci.example/5", updated_at: "2026-12-15T10:06:00Z" }]), { done: true, green: false, missing: [], failed: [{ name: "deploy/preview", conclusion: "failure", url: "https://ci.example/5" }], pending: [], running: ["lint"], queued: [] });
  assert.deepEqual(checkFacts(["lint", "quality"], [...runs, { id: 4, name: "quality", status: "queued", conclusion: null, started_at: "2026-12-15T10:07:00Z" }], []).queued, ["quality"], "lint runs, quality never started");
  assert.deepEqual(checkFacts([], runs, []).green, true, "no required check: nothing to wait for");
  // A check run GitHub lists in_progress with its conclusion set has finished: not running, its conclusion counts.
  const concluded = { ...runs[2], conclusion: "failure", completed_at: "2026-12-15T10:06:00Z" };
  assert.deepEqual(checkFacts(["lint"], [concluded], []), { done: true, green: false, missing: [], failed: [{ name: "lint", conclusion: "failure", url: null }], pending: [], running: [], queued: [] });
  const d = { repository: { ref: { target: { oid: MAIN1 } }, mergeQueue: { entries: { totalCount: 3 } }, pullRequest: { isInMergeQueue: true, reviewDecision: "APPROVED", mergeQueueEntry: { state: "QUEUED", position: 2 }, timelineItems: { nodes: [{ createdAt: at(1), reason: "MERGE_CONFLICT", actor: { login: "github-merge-queue", __typename: "Bot" } }, { createdAt: at(2), reason: null, actor: { login: "kirk", __typename: "User" } }, {}] } } } };
  assert.deepEqual(gateFacts(d), { queue: true, in: true, entry: { state: "QUEUED", position: 2 }, entries: 3, baseOid: MAIN1, review: "APPROVED", removals: [{ at: at(1), reason: "MERGE_CONFLICT", actor: "github-merge-queue", person: false }, { at: at(2), reason: null, actor: "kirk", person: true }] });
  assert.deepEqual([gateFacts({ repository: { mergeQueue: null, pullRequest: {} } }).entries, gateFacts({ repository: { mergeQueue: null, pullRequest: {} } }).queue], [0, false]);
});

test("handover requires the named repository at origin and every push destination", () => {
  const fetch = `git@github.com:${ctx.repoFull}.git`;
  const other = `${ctx.repoFull}-fork`;
  const target = { command: "handover", dir: tmpdir(), fetch, pushes: [fetch] };
  assert.throws(() => repoAtOrigin({ ...target, repo: other }), Error);
  assert.throws(() => repoAtOrigin({ ...target, pushes: [fetch, `https://github.com/${other}`] }), Error);
  assert.throws(() => repoAtOrigin({ ...target, pushes: [tmpdir()] }), Error);
  assert.equal(repoAtOrigin({ ...target, fetch: tmpdir(), repo: ctx.repoFull }), ctx.repoFull);
  assert.equal(repoAtOrigin(target), ctx.repoFull);
});

test("handover accepts SSH aliases that push to the named repository", () => {
  const repo = ctx.repoFull;
  const fetch = `git@github-work:${repo}.git`;
  assert.equal(repoAtOrigin({ repo, fetch, pushes: [fetch, `ssh://git@ssh.github.com:443/${repo}.git`] }), repo);
});

test("repoAtOrigin keeps the spelling of --repo for token lookup", () => {
  const repo = ctx.repoFull;
  assert.equal(repoAtOrigin({ repo, fetch: `https://github.com/${repo.toUpperCase()}` }), repo);
});

test("land: `handover --json` and `--timeout` go with --push only (exit 64 before anything runs)", () => {
  assert.throws(() => parseArgs(["handover", "12", "--json"]), (e) => e.usage && /--json and --timeout go with --push/.test(e.message));
  assert.throws(() => parseArgs(["handover", "12", "--timeout", "60"]), (e) => e.usage);
  assert.deepEqual(parseArgs(["handover", "12", "--push", "--json", "--timeout", "600"]).flags, { _: ["handover", "12"], push: true, json: true, timeout: 600 });
});

const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const env = { ...process.env, ...quiet };
const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env }).trim();

function forkPushRequest(flags) {
  const checkout = mkdtempSync(join(tmpdir(), "pendulum-land-"));
  git(checkout, "init", "-q");
  git(checkout, "remote", "add", "origin", `https://github.com/${ctx.repoFull}`);
  git(checkout, "remote", "set-url", "--push", "origin", "git@github.com:person/app.git");
  const home = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), "pendulum-land-"));
  try {
    saveLocalToken(ctx.repoFull, "test_token");
    return handoverRequest(ctx.issue, { _: ["handover"], checkout, ...flags });
  } finally {
    process.env.HOME = home;
  }
}

test("handover preview accepts an origin that pushes to a fork", () => {
  assert.equal(forkPushRequest().repoFull, ctx.repoFull);
});

test("handover --push refuses an origin that pushes to a fork", () => {
  assert.equal(forkPushRequest({ push: true, repo: ctx.repoFull }).exit, 1);
});

test("land: only a head whose change against its merge base is the diff shown merges: GitHub's branch update passes, anyone else's push does not", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-land-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const person = join(root, "person");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "name: ci\non: push\n");
  writeFileSync(join(work, "app.txt"), "v1\n");
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "base");
  git(work, "push", "-q", "origin", "HEAD:main");
  // The hand-over's branch: exactly the diff shown, on main.
  git(work, "checkout", "-q", "-b", "pendulum-handover/12");
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "name: ci\non: [push, pull_request]\n");
  git(work, "commit", "-q", "-am", "#12: the change Pendulum handed over");
  git(work, "push", "-q", "origin", "HEAD:pendulum-handover/12");
  const shown = execFileSync("git", ["-C", work, "diff", "--full-index", "main", "HEAD"], { encoding: "utf8", env });
  execFileSync("git", ["clone", "-q", origin, person], { env });
  const head = () => git(origin, "rev-parse", "pendulum-handover/12");
  const carries = (h = head(), o = {}) => headCarries({ dir: person, ref: "refs/heads/pendulum-handover/12", head: h, defaultBranch: "main", shown, env, ...o });
  const before = [git(person, "rev-parse", "HEAD"), git(person, "status", "--porcelain")];
  assert.deepEqual(await carries(), { ok: true });
  // main moves on and GitHub merges it into the branch (its update-branch): still the diff shown.
  git(work, "checkout", "-q", "main");
  writeFileSync(join(work, "app.txt"), "v2\n");
  git(work, "commit", "-q", "-am", "main moves");
  git(work, "push", "-q", "origin", "HEAD:main");
  git(work, "checkout", "-q", "pendulum-handover/12");
  git(work, "merge", "-q", "--no-edit", "main");
  git(work, "push", "-q", "origin", "HEAD:pendulum-handover/12");
  assert.deepEqual(await carries(), { ok: true });
  // GitHub said another head than the branch is at now: read again, no verdict.
  assert.deepEqual(await carries("c".repeat(40)), { moved: true });
  // Merged with a merge commit: the head is on main, so only the merge's own base (its first parent) says what it changed.
  git(work, "checkout", "-q", "main");
  git(work, "merge", "-q", "--no-ff", "--no-edit", "pendulum-handover/12");
  git(work, "push", "-q", "origin", "HEAD:main");
  const mergeCommit = git(work, "rev-parse", "HEAD");
  assert.deepEqual(await carries(head(), { onto: mergeCommit }), { ok: true });
  assert.equal((await carries()).ok, false, "against main itself, a merged head changes nothing");
  git(work, "checkout", "-q", "pendulum-handover/12");
  // Anyone else's push: refused by name.
  writeFileSync(join(work, ".github", "workflows", "ci.yml"), "name: ci\non: [push, pull_request]\npermissions: write-all\n");
  git(work, "commit", "-q", "-am", "a little more");
  git(work, "push", "-q", "origin", "HEAD:pendulum-handover/12");
  const extra = await carries();
  assert.equal(extra.ok, false);
  assert.deepEqual([git(person, "rev-parse", "HEAD"), git(person, "status", "--porcelain")], before, "no working tree, index or HEAD touched");
});
