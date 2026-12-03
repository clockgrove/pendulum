// The launch lock (lib/lock.mjs): its steps (takeSteps, releaseSteps, sweepLockSteps, launch.mjs lockedSteps) driven
// with GitHub's answers as plain values: a create of an existing ref is refused (422), a missing ref reads 404, updateRefs
// refuses when the ref is not at beforeOid, and every decision is made on the ref read after. That two launchers racing
// for one ref meet exactly one holder is GitHub's (ref create, updateRefs compare-and-swap), probed live on the scratch
// adopter when the lock landed.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LOCK_STALE_MS, lockOfCommit, lockRef, lockRequest, releaseSteps, sweepLockSteps, takeSteps } from "../scripts/lib/lock.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

const ZERO = "0".repeat(40);
const T0 = Date.parse("2026-11-08T22:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
const base = { repositoryId: "R_1", tree: "t".repeat(40) };
const REF = lockRef(7, "review", "asked-1794175200");
const AUTHOR = { name: "Pendulum", email: "pendulum@users.noreply.github.com" };
/** A lock's ref as GitHub reads it, at `sha` (a commit unless `type`). */
const at = (sha, type = "commit") => (step) => ({ ref: step.ref, object: { sha, type } });
/** The commit a lock taken `ageMs` before T0 points at, or one changed by `over`. */
const taken = (ageMs, over = {}) => ({ message: `${REF}\n\n0123456789abcdef`, author: { ...AUTHOR, date: iso(T0 - ageMs) }, ...over });
const byLock = (answers) => inOrder(answers, (s) => s.lock);
const take = (answers, over = {}) => stepsOf(takeSteps(REF, { base, now: () => T0, ...over }), byLock(answers));
const kinds = (asked) => asked.map((s) => (s.lock === "swap" ? `swap ${s.before}->${s.after === ZERO ? "ZERO" : s.after}` : s.lock));

test("lock: a free ref is taken; one held is the holder's, told when it was taken; a refusal with no ref after it, twice, is thrown", async () => {
  const free = await take({ commit: { sha: "c1" }, create: {} });
  assert.deepEqual(free.value, { taken: true, oid: "c1" });
  assert.deepEqual(kinds(free.asked), ["commit", "create"]);
  const [made] = free.asked;
  assert.deepEqual([made.body.message.split("\n")[0], made.body.author, made.body.tree, made.body.parents], [REF, { ...AUTHOR, date: iso(T0) }, base.tree, []]);
  assert.equal(lockOfCommit(REF, { sha: "c1", type: "commit" }, made.body).foreign, false, "the commit it makes reads back as Pendulum's own");
  assert.notEqual(made.body.message, (await take({ commit: { sha: "c1" }, create: {} })).asked[0].body.message, "two launchers in one second make two commits");

  const held = await take({ commit: { sha: "c1" }, create: refusal(422), ref: at("h1"), object: taken(60_000) });
  assert.deepEqual(held.value, { taken: false, at: iso(T0 - 60_000) });
  assert.deepEqual(kinds(held.asked), ["commit", "create", "ref", "object"], "a fresh lock is read, never swapped");

  const released = await take({ commit: { sha: "c1" }, create: [refusal(422), {}], ref: refusal(404) });
  assert.deepEqual(released.value, { taken: true, oid: "c1" }, "its holder released it between the refused create and the read: the next create decides");
  const gone = await take({ commit: { sha: "c1" }, create: refusal(422), ref: refusal(404) });
  assert.equal(gone.error.status, 422);
  assert.deepEqual(kinds(gone.asked), ["commit", "create", "ref", "create", "ref"], "two tries, then the refusal itself");
  const broken = await take({ commit: { sha: "c1" }, create: refusal(500) });
  assert.equal(broken.error.status, 500, "any other refusal is no answer about the lock");
  assert.deepEqual(kinds(broken.asked), ["commit", "create"]);
});

test("lock: a stale lock is taken over by a compare-and-swap from the oid read, and only a read back says who holds it", async () => {
  for (const age of [LOCK_STALE_MS - 60_000, LOCK_STALE_MS]) {
    const fresh = await take({ commit: { sha: "c1" }, create: refusal(422), ref: at("h1"), object: taken(age) });
    assert.deepEqual(fresh.value, { taken: false, at: iso(T0 - age) }, "a lock no older than the bound is never taken over");
    assert.ok(!fresh.asked.some((s) => s.lock === "swap"), "no swap asked");
  }
  const stale = LOCK_STALE_MS + 60_000;
  const won = await take({ commit: { sha: "c1" }, create: refusal(422), ref: [at("h1"), at("c1")], object: [taken(stale), taken(0)], swap: {} });
  assert.deepEqual(won.value, { taken: true, oid: "c1", tookOver: iso(T0 - stale) });
  assert.deepEqual(kinds(won.asked), ["commit", "create", "ref", "object", "swap h1->c1", "ref", "object"]);
  // The other taker, which read the same stale lock: its swap is refused, and the ref read after names the winner.
  const lost = await take({ commit: { sha: "c2" }, create: refusal(422), ref: [at("h1"), at("c1")], object: [taken(stale), taken(0)], swap: refusal(0) });
  assert.deepEqual(lost.value, { taken: false, at: iso(T0) });
  // The swap's answer is not trusted: an ok with another's oid read after is not a take.
  assert.equal((await take({ commit: { sha: "c2" }, create: refusal(422), ref: [at("h1"), at("c1")], object: [taken(stale), taken(0)], swap: {} })).value.taken, false);
  assert.ok(![...won.asked, ...lost.asked].some((s) => s.lock === "swap" && s.after === ZERO), "never a delete then a create");
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "lock.mjs"), "utf8"), /method: "DELETE"/, "no unconditional delete");
});

test("lock: a foreign ref blocks its cue but is never taken over by a launcher; the dispatcher's pass releases it", async () => {
  const foreign = [
    [{ type: "tag" }, null],
    [{}, taken(LOCK_STALE_MS * 4, { author: { name: "someone", email: "x@example.com", date: iso(T0) } })],
    [{}, taken(LOCK_STALE_MS * 4, { message: "hello" })],
    [{}, taken(LOCK_STALE_MS * 4, { author: { ...AUTHOR, date: "soon" } })],
  ];
  for (const [{ type = "commit" }, commit] of foreign) {
    const r = await take({ commit: { sha: "c1" }, create: refusal(422), ref: at("f1", type), object: commit });
    assert.deepEqual(r.value, { taken: false, at: null, foreign: true });
    assert.ok(!r.asked.some((s) => s.lock === "swap"));
    if (type !== "commit") assert.ok(!r.asked.some((s) => s.lock === "object"), "no commit read for another kind of object");
  }
  // The dispatcher's pass over listLocks' answer: the foreign and the stale released, the live kept, at most `max`.
  const lock = (ref, sha, type = "commit") => ({ ref, object: { sha, type } });
  const locks = [lock(REF, "f1", "tag"), lock(lockRef(8, "work", "stint-1"), "s1"), lock(lockRef(9, "work", "stint-2"), "l1"), lock(lockRef(10, "work", "stint-3"), "s2")];
  const commits = { s1: taken(LOCK_STALE_MS + 1, { message: locks[1].ref }), l1: taken(60_000, { message: locks[2].ref }), s2: taken(LOCK_STALE_MS + 1, { message: locks[3].ref }) };
  const sweep = (over, answers = {}) => stepsOf(sweepLockSteps(locks, { base, now: () => T0, ...over }), byLock({ object: (s) => commits[s.oid], swap: {}, ref: refusal(404), ...answers }));
  const swept = await sweep({});
  assert.deepEqual(swept.value.map((x) => x.action), ["released", "released", "kept", "released"]);
  assert.equal(swept.value[0].reason, "foreign lock");
  assert.match(swept.value[1].reason, /^stale since /);
  assert.match(swept.value[2].reason, /^held since /);
  assert.deepEqual(swept.asked.filter((s) => s.lock === "swap").map((s) => [s.ref, s.before, s.after]), [[REF, "f1", ZERO], [locks[1].ref, "s1", ZERO], [locks[3].ref, "s2", ZERO]], "a compare-and-swap delete from the oid read");
  assert.deepEqual((await sweep({ max: 1 })).value.map((x) => x.action), ["released", "skipped", "skipped", "skipped"], "at most max released a pass; the rest wait, unread, for the next tick");
  const changed = await sweep({}, { swap: refusal(0), ref: (s) => ({ ref: s.ref, object: { sha: "new", type: "commit" } }), object: (s) => (s.oid === "new" ? taken(0) : commits[s.oid]) });
  assert.match(changed.value[1].reason, /; changed meanwhile$/, "taken over meanwhile: left to its new holder");
  const stuck = await sweep({}, { swap: refusal(0), ref: (s) => ({ ref: s.ref, object: locks.find((l) => l.ref === s.ref).object }) });
  assert.deepEqual(stuck.value.map((x) => x.reason), ["unreadable (0)", "unreadable (0)", stuck.value[2].reason, "unreadable (0)"], "still there after a refused swap: tried again next tick");
});

test("release: only the lock taken as that oid is dropped", async () => {
  const release = (answers) => stepsOf(releaseSteps(REF, { oid: "c1", base }), byLock(answers));
  const ours = await release({ swap: {}, ref: refusal(404) });
  assert.equal(ours.value, true);
  assert.deepEqual(kinds(ours.asked), ["swap c1->ZERO", "ref"]);
  assert.equal((await release({ swap: refusal(0), ref: refusal(404) })).value, false, "already gone: not an error");
  // Taken over meanwhile (a holder past the bound): the late release leaves the new holder's lock.
  assert.equal((await release({ swap: refusal(0), ref: at("theirs"), object: taken(0) })).value, false);
  const still = await release({ swap: refusal(0), ref: at("c1"), object: taken(0) });
  assert.equal(still.error.status, 0, "still ours after the swap: thrown, taken over once stale");
});

test("launcher: a second launcher of one stage start, hand-over or end does nothing; the holder's lock goes after it, unless it keeps it", async () => {
  const { launchCue, lockedSteps, stageLock } = await import("../scripts/launch.mjs");
  const run = { n: 9, base, out: (o) => ({ issue: 9, ...o }) };
  const end = stageLock(9, { kind: "stage", want: "ended", claim: "a1b2c3d4e5f6" }, { stage: "work" });
  assert.equal(end, "refs/pendulum-launch/9/work-ended-a1b2c3d4e5f6");
  const locked = async (ref, answers, keep = false, fail = null) => {
    const acted = [];
    const r = await stepsOf(
      lockedSteps(run, ref, async (hold) => {
        acted.push("acted");
        hold.keep = keep;
        if (fail) throw fail;
        return { exit: "done" };
      }),
      (step) => (acted.push(step.lock), byLock(answers)(step)),
    );
    return { ...r, acted };
  };
  const other = await locked(end, { commit: { sha: "c2" }, create: refusal(422), ref: at("c1"), object: { message: end, author: { ...AUTHOR, date: new Date().toISOString() } } });
  assert.match(other.value.reason, /another launcher holds pendulum-launch\/9\/work-ended-a1b2c3d4e5f6/);
  assert.deepEqual(other.acted, ["commit", "create", "ref", "object"], "the second launcher does nothing");
  const foreign = await locked(end, { commit: { sha: "c2" }, create: refusal(422), ref: at("f1", "tag") });
  assert.match(foreign.value.reason, /a lock Pendulum did not make holds/);
  const holder = await locked(end, { commit: { sha: "c1" }, create: {}, swap: {}, ref: refusal(404) });
  assert.deepEqual(holder.value, { exit: "done" });
  assert.deepEqual(holder.acted, ["commit", "create", "acted", "swap", "ref"], "an end's lock is released after it (the record, now stopped, turns later launchers away)");
  const failed = await locked(end, { commit: { sha: "c1" }, create: {}, swap: {}, ref: refusal(404) }, false, new Error("vendor"));
  assert.equal(failed.error.message, "vendor");
  assert.deepEqual(failed.acted, ["commit", "create", "acted", "swap", "ref"], "released whatever the holder did");
  // A hand-over keeps its lock: the same request is answered once, even by a launcher that comes after.
  const ask = stageLock(9, { kind: "stage", want: "token", claim: "a1b2c3d4e5f6", ask: 1794175200 }, { stage: "work" });
  const kept = await locked(ask, { commit: { sha: "c1" }, create: {} }, true);
  assert.deepEqual([kept.value.exit, kept.acted], ["done", ["commit", "create", "acted"]]);
  assert.match((await locked(null, {})).value.reason, /no stable cue to lock/);
  assert.notEqual(stageLock(9, { kind: "stage", want: "token", claim: "a1b2c3d4e5f6", ask: 1794177600 }, { stage: "work" }), ask, "the stage's next request is its own cue");
  const cross = stageLock(4, { want: "cross-os", claim: "a1b2c3d4e5f6", ask: 1 }, { stage: "work" });
  assert.equal(cross, "refs/pendulum-launch/4/work-cross-os-a1b2c3d4e5f6-1", "a cross-OS request is its own cue, apart from the token's and the end's");
  assert.equal(stageLock(9, { kind: "stage", want: "ended", claim: "../x" }, { stage: "work" }), null, "a claim not of Pendulum's form locks nothing");
  // The work's end starting the review and the PR's labeled event (two Action runs) meet at one cue.
  const review = { pr: 40, labelled: true, since: "2026-11-08T22:00:05Z" };
  const fromEnd = launchCue({ kind: "stage", issue: 9 }, "review", { review });
  assert.equal(fromEnd, launchCue({ kind: "review", issue: 9 }, "review", { review }));
  assert.equal(launchCue({ kind: "stage", issue: 9 }, "work", { runningSince: "2026-11-08T21:00:00Z" }), "stint-1794171600", "a work start after an end is the Running stint's cue, as the sweep's is");
});

test("lock: each step is the GitHub request it names: create carries the commit, a takeover swaps from the stale oid to ours, a release from ours to nothing", async () => {
  const repo = { full: "acme/widgets" };
  const stale = LOCK_STALE_MS + 60_000;
  const won = await take({ commit: { sha: "c1" }, create: refusal(422), ref: [at("h1"), at("c1")], object: [taken(stale), taken(0)], swap: {} });
  const [commit, create, ref, object, swap] = won.asked.map((s) => lockRequest(repo, s));
  assert.deepEqual([commit.method, commit.path, commit.body], ["POST", "repos/acme/widgets/git/commits", won.asked[0].body]);
  assert.deepEqual(create, { method: "POST", path: "repos/acme/widgets/git/refs", body: { ref: REF, sha: "c1" } });
  assert.deepEqual(ref, { method: "GET", path: "repos/acme/widgets/git/ref/pendulum-launch/7/review-asked-1794175200" });
  assert.deepEqual(object, { method: "GET", path: "repos/acme/widgets/git/commits/h1" });
  assert.match(swap.query, /updateRefs\(input: \{ repositoryId: \$repositoryId, refUpdates: \$refUpdates \}\)/);
  assert.deepEqual(swap.variables, { repositoryId: "R_1", refUpdates: [{ name: REF, beforeOid: "h1", afterOid: "c1", force: true }] });
  const released = await stepsOf(releaseSteps(REF, { oid: "c1", base }), byLock({ swap: {}, ref: refusal(404) }));
  assert.deepEqual(lockRequest(repo, released.asked[0]).variables.refUpdates, [{ name: REF, beforeOid: "c1", afterOid: ZERO, force: true }]);
});
