// `pendulum resume` (lib/resume.mjs): its steps driven with GitHub's data as plain values, so the reads it makes, the
// refusals that write nothing, the writes and the read back are what these test; and the decision every pass makes
// (reconcile.mjs) on the facts a stop between its two writes leaves.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEASE_MS, exitRecord, exitsBody, factsOf, leaseBody, reconcile } from "../scripts/lib/reconcile.mjs";
import { clockText } from "../scripts/lib/clock.mjs";
import { READ_BACK, resumeCounted, resumeIO, resumeNext, resumeObjective, resumeSteps, resumeVerdict, unreadRefusal } from "../scripts/lib/resume.mjs";
import { blockMarker, pendulumAppId, selfLogin, setPendulumApp, setSelf } from "../scripts/lib/logic.mjs";
import { pickEnds } from "../scripts/lib/act.mjs";

setSelf("pendulum-dev");
const ME = { login: "pendulum-dev", type: "User", id: 1 };
const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const blocked = { kind: "blocked", stage: "review", at: at(-30), cause: "work", reason: "validation red" };
/** A Blocked notice of Pendulum's own whose record names its way on. */
const notice = (next, written = at(-29)) => ({ id: 3, user: ME, html_url: "n", created_at: written, updated_at: written, body: `<!-- pendulum:7:blocked:review:r1 -->\nBlocked (review): validation red.\n${blockMarker("work", 9, { stage: "review", reason: "validation red", next })}` });
/** Facts as readFacts returns them: an open Objective Blocked in review with its draft PR, plus what the case says. */
const facts = (more = {}) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits: [blocked], ledger: { items: [], revisions: [], proofs: [] }, pr: { number: 9, state: "open", draft: true, head: "a".repeat(40), base: "clean", mergeableState: "clean", review: false, mergedAt: null }, holder: "local:host:1", go: null, goUnread: false, answered: null, merge: null, rebase: null, queue: false, reopened: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: 24 * 3600_000, read: { comments: [notice("work")] }, ...more });
const issueWith = (f, more) => ({ ...f, issue: { ...f.issue, ...more } });

/**
 * Drive resumeSteps, answering each step from `answers` (a function of the step; Pendulum's App id `app`, 42 unless a
 * case says, for its read);
 * returns the result and the steps made.
 */
function run(answers, { app = 42, ...opts } = {}) {
  const made = [];
  const steps = resumeSteps(7, { repo: "acme/app", readBack: { tries: 3, pauseMs: 1000 }, ...opts });
  let r = steps.next();
  while (!r.done) {
    made.push(r.value);
    const a = r.value.read === "app" ? app : answers(r.value);
    r = a instanceof Error ? steps.throw(a) : steps.next(a);
  }
  return { result: r.value, made };
}
const writesOf = (made) => made.filter((s) => s.write).map((s) => s.write);

test("a Blocked Objective is resumed by Draft added then removed, the go read back from its facts, with the next command", () => {
  let reads = 0;
  const after = issueWith(facts({ go: at(1), exits: [blocked] }), {});
  const { result, made } = run((s) => {
    if (s.read === "user") return ME;
    if (s.read === "facts") return reads++ === 0 ? { url: "https://github.com/acme/app/issues/7", facts: facts() } : { url: null, facts: reads === 2 ? facts({ goUnread: true }) : after };
    if (s.read === "permission") return true;
    if (s.read === "queue") return false;
    return undefined;
  });
  assert.deepEqual(writesOf(made), ["add", "remove"]);
  assert.deepEqual(made.filter((s) => s.pause).map((s) => s.pause), [READ_BACK.pauseMs], "read again while the timeline does not show the go yet");
  assert.deepEqual([result.outcome, result.exit, result.go], ["resumed", 0, at(1)]);
  assert.deepEqual(result.from, { state: "Blocked", exit: { kind: "blocked", stage: "review", at: at(-30), cause: "work", reason: "validation red" } });
  assert.deepEqual([result.to.state, result.to.action], ["Queued", "start work"]);
  assert.deepEqual(result.writes, [{ op: "add", label: "pendulum:draft" }, { op: "remove", label: "pendulum:draft" }]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app"]);
  assert.deepEqual([result.schema, result.repo, result.issue, result.url, result.route], ["pendulum-resume/1", "acme/app", 7, "https://github.com/acme/app/issues/7", "actions"]);
});

test("a Blocked Objective resumed with an open Blocked-by dependency shows Waiting and names it, where one with none shows Queued", () => {
  const resumed = (relations, counted = relations.length) => {
    let reads = 0;
    return run((s) => {
      if (s.read === "user") return ME;
      if (s.read === "facts") return { url: "u", counted: { total_blocked_by: counted }, facts: reads++ === 0 ? facts() : facts({ go: at(1) }) };
      if (s.read === "blockers") return relations;
      return s.read === "permission";
    });
  };
  const waiting = resumed([{ number: 1558, state: "open", repo: "acme/app" }, { number: 3, state: "closed", repo: "acme/app" }]);
  assert.deepEqual([waiting.result.outcome, waiting.result.to.state, waiting.result.blockers], ["resumed", "Waiting", { open: ["#1558"], unseen: 0 }]);
  const unseen = resumed([], 1);
  assert.deepEqual([unseen.result.to.state, unseen.result.blockers], ["Waiting", { open: [], unseen: 1 }], "a counted blocker the read left out still holds it");
  const free = resumed([]);
  assert.deepEqual([free.result.to.state, free.result.blockers, free.made.some((s) => s.read === "blockers")], ["Queued", { open: [], unseen: 0 }, false]);
});

test("after a person's stop, resume only removes Draft, and a local Objective with no serve here names serve", () => {
  const stopped = issueWith(facts({ exits: [{ kind: "stopped", stage: "work", at: at(-10) }], read: { comments: [] } }), { draft: true, local: true });
  let reads = 0;
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: reads++ ? issueWith(stopped, { draft: false }) : stopped } : s.read === "permission" ? true : false), { serve: null, checkout: "/src/app" });
  assert.deepEqual(writesOf(made), ["remove"]);
  assert.equal(result.outcome, "resumed");
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app", "pendulum serve --checkout /src/app"]);
});

test("a refusal writes nothing: a stage's live lease, and a caller who cannot push", () => {
  const live = { holder: "run:5", route: "actions", action: "review", since: at(-3), renewed: NOW - 60_000, expires: NOW - 60_000 + LEASE_MS, live: true };
  const held = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts({ lease: live }) } : true));
  assert.deepEqual([writesOf(held.made), held.result.outcome, held.result.exit, held.result.refused.code], [[], "refused", 1, "lease"]);
  assert.deepEqual(held.result.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app"]);
  const triager = run((s) => (s.read === "user" ? { login: "tri", type: "User" } : s.read === "facts" ? { url: null, facts: facts() } : s.read === "permission" ? false : false));
  assert.deepEqual([writesOf(triager.made), triager.result.refused.code], [[], "push"]);
});

test("a Block whose notice says only a restart gets past it is refused, naming the restart", () => {
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts({ read: { comments: [notice("replan")] } }) } : true));
  assert.deepEqual([writesOf(made), made.some((s) => s.read === "permission"), result.refused.code], [[], false, "replan"]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum restart 7 --repo acme/app --check"]);
});

test("a PR in the merge queue is refused before any write", () => {
  const ready = facts({ exits: [{ kind: "delivered", stage: "work", at: at(-5), pr: 9 }], pr: { ...facts().pr, draft: false } });
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: ready } : s.read === "permission" ? true : s.read === "queue" ? s.pr === 9 : undefined));
  assert.deepEqual([writesOf(made), result.refused.code], [[], "queue"]);
});

test("a go written but never read back is unconfirmed, exit 2, and names the same resume again", () => {
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts() } : s.read === "permission" ? true : undefined));
  assert.deepEqual([made.filter((s) => s.read === "facts").length, result.outcome, result.exit], [1 + 3, "unconfirmed", 2]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum resume 7 --repo acme/app"]);
});

test("a stop landing between resume's two writes is harmless: the go after it decides as it would have", () => {
  // Between the writes Draft is on, so a pass reads a person's stop: the stopped pass (dispatch.mjs) tidies an In-review
  // Objective as applyStop does (its PR a draft, its review label off, no exit record) and starts nothing.
  const delivered = { kind: "delivered", stage: "work", at: at(-20), pr: 9 };
  const ready = { ...facts().pr, draft: false, review: true };
  const between = issueWith(facts({ exits: [delivered], pr: ready, goUnread: true }), { draft: true });
  assert.deepEqual([reconcile(between).stops, reconcile(between).action], [true, "stop"]);
  // Draft removed: the go is the removal after the newest exit record, read the same whether or not the stop landed.
  const go = at(1);
  const plain = facts({ exits: [delivered], pr: ready, go });
  const tidied = facts({ exits: [delivered], pr: { ...ready, draft: true, review: false }, go });
  assert.deepEqual([reconcile(tidied).state, reconcile(tidied).action], [reconcile(plain).state, reconcile(plain).action]);
  assert.deepEqual([reconcile(plain).state, reconcile(plain).action], ["Queued", "start work"]);
  const v = resumeVerdict(facts({ exits: [delivered], pr: ready }));
  assert.equal(resumeCounted(tidied, v), true);
  // A Blocked Objective is no In-review one: the stopped pass passes it by, and its PR is a draft already.
  assert.deepEqual([reconcile(facts({ go })).state, reconcile(facts({ go })).action], ["Queued", "start work"]);
});

test("a go already on the timeline after the Block is reported, with nothing written", () => {
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts({ go: at(-1) }) } : s.read === "permission" ? true : false));
  assert.deepEqual([writesOf(made), result.outcome, result.exit, result.go], [[], "already", 0, at(-1)]);
});

test("Pendulum's App's own exit records, lease and Blocked notice count once its id is primed, before the facts are read", async () => {
  // The Actions route writes them as the App's bot; this process's own login is the person's.
  const BOT = { login: "pendulum-app[bot]", type: "Bot", id: 900 };
  const via = { id: 42, slug: "pendulum-app" };
  const byApp = (id, body, when) => ({ id, user: BOT, performed_via_github_app: via, html_url: `c${id}`, created_at: when, updated_at: when, body });
  const lease = (renewed) => byApp(10, leaseBody(7, { holder: "run:5", route: "actions", action: "review", since: at(-40), renewed }), at(-40));
  const comments = (renewed, next) => [byApp(11, exitsBody(7, [exitRecord({ kind: "blocked", stage: "review", cause: "work", at: at(-30) })]), at(-30)), lease(renewed), byApp(12, `<!-- pendulum:7:blocked:review:r1 -->\nBlocked (review).\n${blockMarker("work", 9, { stage: "review", reason: "red", next })}`, at(-29))];
  const read = (cs) => factsOf({ issue: { number: 7, labels: ["pendulum:objective"], state: "open" }, comments: cs, now: NOW, maxParts: 6, read: { comments: cs } });
  try {
    setPendulumApp(null);
    assert.deepEqual([read(comments(NOW - 60_000, "resume")).exits.length, read(comments(NOW - 60_000, "resume")).lease], [0, null], "unprimed: the App's records are a stranger's");
    assert.equal(await resumeIO({ owner: "acme", name: "app", full: "acme/app" }, 7, { token: "t" }, { appId: 42 })({ read: "app" }), 42, "the --app id is primed as given");
    const live = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: read(comments(NOW - 60_000, "resume")) } : true), { app: 42 });
    assert.deepEqual([live.made.filter((x) => x.read).map((x) => x.read).slice(0, 3), writesOf(live.made), live.result.refused.code, live.result.app], [["user", "app", "facts"], [], "lease", 42]);
    const replan = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: read(comments(NOW - 2 * LEASE_MS, "replan")) } : true), { app: 42 });
    assert.equal(replan.result.refused.code, "replan", "the App's notice speaks for its Block");
    const done = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: read(comments(NOW - 2 * LEASE_MS, "resume")) } : s.read === "permission"), { app: 42 });
    assert.deepEqual([done.result.from.state, writesOf(done.made)], ["Blocked", ["add", "remove"]]);
  } finally {
    setPendulumApp(null);
  }
});

test("the Block's own record says its way on; a notice speaks for it only when written at or after it", () => {
  const answers = (f) => (s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: f } : s.read === "permission" ? true : s.read === "queue" ? false : undefined);
  // A replan notice of an earlier Block, then a newer Block whose own notice never landed.
  const stale = run(answers(facts({ read: { comments: [notice("replan", at(-60))] } })));
  assert.deepEqual(writesOf(stale.made), ["add", "remove"]);
  // The record's own `next` (session.mjs applyExit writes it with the Block) decides, whatever the notice says.
  const recorded = run(answers(facts({ exits: [{ ...blocked, next: "replan" }], read: { comments: [notice("resume")] } })));
  assert.deepEqual([writesOf(recorded.made), recorded.result.refused.code, recorded.result.from.exit.next], [[], "replan", "replan"]);
  assert.equal(exitRecord({ kind: "blocked", stage: "work", cause: "setup", next: "resume", at: at(0) }).next, "resume");
});

test("a failed read before any write refuses with nothing written; one after the writes is unconfirmed, exit 2, the writes listed", () => {
  const fail = (what) => (s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts() } : s.read === what ? new Error("HTTP 502") : s.read === "permission" ? true : false);
  for (const what of ["permission", "queue"]) {
    const { result, made } = run(fail(what));
    assert.deepEqual([writesOf(made), result.outcome, result.exit, result.refused.code], [[], "refused", 1, "unread"], what);
  }
  let reads = 0;
  const { result } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? (reads++ ? new Error("HTTP 502") : { url: null, facts: facts() }) : s.read === "permission" ? true : s.read === "queue" ? false : undefined));
  assert.deepEqual([result.outcome, result.exit, result.writes.map((w) => w.op), result.to], ["unconfirmed", 2, ["add", "remove"], null]);
  assert.notEqual(result.error, null);
});

test("Draft added and its removal failed: the result says the Objective is stopped (Draft on) until the removal lands", () => {
  const { result } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts() } : s.read === "permission" ? true : s.read === "queue" ? false : s.write === "remove" ? new Error("HTTP 502") : undefined));
  assert.deepEqual([result.outcome, result.exit, result.writes.map((w) => w.op), result.stopped], ["failed", 2, ["add"], true]);
  assert.equal(run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: facts() } : s.read === "permission" ? true : s.read === "queue" ? false : s.write === "add" ? new Error("HTTP 502") : undefined)).result.stopped, false, "nothing written: not stopped by the resume");
});

test("with no App id an Actions-route Objective is refused (app), naming --app and the variable; a local one goes on", () => {
  const answers = (f) => (s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: f } : s.read === "permission" ? true : s.read === "queue" ? false : undefined);
  // What the App's records read as when its id is unknown: no exit, no lease.
  const { result, made } = run(answers(facts({ exits: [] })), { app: null });
  assert.deepEqual([writesOf(made), result.refused.code, result.exit, result.app], [[], "app", 1, null]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum resume 7 --repo acme/app --app <ID>", "gh variable set PENDULUM_APP_ID --body <ID> --repo acme/app"]);
  const closed = run(answers(issueWith(facts(), { open: false })), { app: null });
  assert.equal(closed.result.refused.code, "closed", "a closed issue needs no record");
  // The local route writes its records as the person: no App id needed.
  const local = run(answers(issueWith(facts({ exits: [{ kind: "stopped", stage: "work", at: at(-10) }] }), { draft: true, local: true })), { app: null });
  assert.deepEqual(writesOf(local.made), ["remove"]);
});

test("a caller's App id and login stand: resume keeps a known App id and restores its own login after", async () => {
  const repo = { owner: "acme", name: "app", full: "acme/app" };
  try {
    setPendulumApp(42);
    setSelf("serve-login");
    const real = resumeIO(repo, 7, { token: "t" }, {});
    // Its read of the App id comes back with the known one, never a read that could return null and unset it.
    const io = async (s) => (s.read === "user" ? (setSelf("caller"), { login: "caller" }) : s.read === "app" ? real(s) : s.read === "facts" ? { url: null, facts: issueWith(facts(), { open: false }) } : undefined);
    const r = await resumeObjective(repo, 7, { token: "t" }, { io });
    assert.deepEqual([r.app, r.refused.code, pendulumAppId(), selfLogin()], [42, "closed", 42, "serve-login"]);
  } finally {
    setPendulumApp(null);
    setSelf("pendulum-dev");
  }
});

// #1326: a pick a person's Draft met, its lease expired with no exit record since: a lost stage, which no pass takes
// while Draft is on. Resume removes Draft alone, and the lost-stage rule takes it from there.
const expired = (route, action, holder) => ({ holder, route, action, since: at(-20), renewed: NOW - 2 * LEASE_MS, expires: NOW - LEASE_MS, live: false, commentId: 5 });
const pick = expired("actions", "start work", "run:5");

test("Draft on and its stage lost: resume removes Draft alone and names what the lost-stage rule does next; Draft off, it is refused as before", () => {
  const lost = issueWith(facts({ lease: pick }), { draft: true });
  const v = resumeVerdict(lost);
  assert.deepEqual([v.refuse, v.writes, v.needsGo, v.from.state], [undefined, ["remove"], false, "Draft"]);
  assert.deepEqual([v.lost.route, v.lost.action], ["actions", "wait"], "the rule reads what its job shows first");
  // Draft removed: every pass reads the lost stage, and the dispatcher's read of its job relaunches it or Blocks it.
  const after = issueWith(lost, { draft: false });
  assert.equal(resumeCounted(after, v), true, "no go needed: Draft's removal is the go");
  assert.deepEqual([reconcile(after).lost, reconcile(after).action, reconcile(after).event], [true, "wait", "lost-read"]);
  assert.deepEqual([reconcile({ ...after, lost: { relaunch: true } }).action, reconcile({ ...after, lost: { relaunch: true } }).relaunch], ["start work", true]);
  assert.deepEqual([reconcile({ ...after, lost: { relaunch: false, cause: "pendulum" } }).state, reconcile({ ...after, lost: { relaunch: false } }).action], ["Blocked", "block"]);
  // While Draft is on, nothing acts on it: the stop is all any pass reads.
  assert.deepEqual([reconcile({ ...lost, lost: { relaunch: true } }).stops, reconcile({ ...lost, lost: { relaunch: true } }).lost], [true, undefined]);
  let reads = 0;
  const { result, made } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: reads++ ? after : lost } : s.read === "permission" ? true : s.read === "queue" ? false : undefined));
  assert.deepEqual([writesOf(made), result.outcome, result.exit, result.lost.action], [["remove"], "resumed", 0, "wait"]);
  assert.deepEqual([result.to.state, result.to.action], ["Running", "wait"]);
  assert.deepEqual(result.next, [{ why: "the lost-stage rule relaunches it or Blocks it; resume after a Block", command: "pendulum wait 7 --repo acme/app" }]);
  assert.deepEqual(resumeVerdict(after).refuse.code, "lost", "Draft off: the lost-stage rule owns it, nothing written");
  assert.equal(resumeVerdict(after).lost.route, "actions");
});

test("Draft on and a local loop's stage lost: resume removes Draft and names that machine's serve; past the claim pause the rule Blocks it", () => {
  const away = expired("local", "work", "local:host:9:stage:7");
  const lost = issueWith(facts({ lease: away, read: { comments: [] } }), { draft: true, local: true });
  const v = resumeVerdict(lost);
  assert.deepEqual([v.writes, v.lost.route, v.lost.action], [["remove"], "local", "wait"]);
  const after = issueWith(lost, { draft: false });
  // Draft off: that machine's serve takes it up again (`resume`), and past the claim pause it Blocks.
  assert.deepEqual([reconcile(after).event, reconcile({ ...after, resume: true }).action], ["local-pause", "start work"]);
  assert.deepEqual(reconcile({ ...after, now: NOW + 25 * 3600_000 }).action, "block");
  let reads = 0;
  const { result } = run((s) => (s.read === "user" ? ME : s.read === "facts" ? { url: null, facts: reads++ ? after : lost } : s.read === "permission" ? true : s.read === "queue" ? false : undefined), { serve: null, checkout: "/src/app" });
  assert.equal(result.outcome, "resumed");
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum serve --checkout /src/app", "pendulum wait 7 --repo acme/app"]);
  assert.equal(resumeVerdict(after).refuse.code, "away", "Draft off: refused as before");
  const gone = issueWith(facts({ lease: away, now: NOW + 25 * 3600_000, read: { comments: [] } }), { draft: true, local: true });
  assert.deepEqual([resumeVerdict(gone).writes, resumeVerdict(gone).lost.action], [["remove"], "block"]);
  assert.deepEqual(resumeNext({ issue: 7, repo: "acme/app", route: "local", outcome: "resumed", lost: resumeVerdict(gone).lost }).map((x) => x.why), ["the lost-stage rule Blocks it; resume after the Block"]);
});

test("a pick a stop met, taken over and ended with a stopped record, reads as held, then stopped, never lost", () => {
  // act.mjs takePick adopts run:5's pick in place as its work stage's lease (its `since` kept), session.mjs stoppedEnd
  // writes the `stopped` record, and endLease releases the lease once that record reads back.
  const taken = { ...pick, holder: "run:5:work:7", action: "work", renewed: NOW - 60_000, expires: NOW - 60_000 + LEASE_MS, live: true };
  const stopped = { kind: "stopped", stage: "work", at: at(-19), reason: "`pendulum:draft` was applied" };
  // Taken, its record not yet written: the stage holds it, and resume waits for it.
  const holding = issueWith(facts({ lease: taken }), { draft: true });
  assert.deepEqual([reconcile(holding).state, reconcile(holding).action, reconcile(holding).event], ["Queued", "wait", "lease"]);
  assert.equal(resumeVerdict(holding).refuse.code, "lease");
  // Recorded, then released; or its release lost, the lease expired: either way a stop, never a lost stage.
  for (const lease of [{ ...taken }, null, { ...taken, renewed: NOW - 2 * LEASE_MS, expires: NOW - LEASE_MS, live: false }]) {
    const held = issueWith(facts({ lease, exits: [blocked, stopped] }), { draft: true });
    const v = resumeVerdict(held);
    const off = issueWith(held, { draft: false });
    if (lease?.live) {
      assert.deepEqual([reconcile(held).state, v.refuse.code], ["Queued", "lease"], "until endLease releases it");
      continue;
    }
    assert.deepEqual([reconcile(held).state, reconcile(held).action], ["Queued", "nothing"], "nothing left to tidy");
    assert.deepEqual([v.lost, v.writes, v.needsGo], [undefined, ["remove"], false]);
    assert.deepEqual([reconcile(off).lost, reconcile(off).action, reconcile(off).why], [undefined, "start work", "started again after its stop"]);
  }
});

test("takePick ends only the pick of the run that started its stage, never a closed issue that never ran", () => {
  const who = { holder: "run:5:work:7", route: "actions" };
  const live = (l) => ({ ...l, renewed: NOW - 60_000, expires: NOW - 60_000 + LEASE_MS, live: true });
  const leases = {
    none: null,
    unread: { unread: true },
    local: expired("local", "start work", "local:host:9"),
    "start review": live(expired("actions", "start review", "run:5")),
    "live work": live(expired("actions", "work", "run:5:work:7")),
    "start work, live": live(pick),
    "start work, expired": pick,
    "another run's start work": live(expired("actions", "start work", "run:6")),
  };
  const ends = Object.fromEntries(Object.entries(leases).map(([k, lease]) => [k, pickEnds({ lease, exits: [blocked], stop: "draft", stage: "work", who })]));
  assert.deepEqual(ends, { none: false, unread: false, local: false, "start review": false, "live work": false, "start work, live": true, "start work, expired": true, "another run's start work": false });
  assert.equal(pickEnds({ lease: pick, exits: [blocked], stop: "draft", stage: "work", who: { holder: "local:host:9:stage:7", route: "local" } }), false, "a local loop ends its own");
  // A closed issue: only once a stage has run on it (a stopped record would earn a never-run one a finish card).
  assert.deepEqual([[], null, [blocked]].map((exits) => pickEnds({ lease: pick, exits, stop: "closed", stage: "work", who })), [false, false, true]);
});

test("Draft on and a local loop's stage paused under its lease: resume removes Draft and says it waits for that serve, not a lost stage", () => {
  const paused = { kind: "paused", stage: "work", at: at(-19), event: "outage" };
  const lease = expired("local", "work", "local:host:9:stage:7");
  const held = issueWith(facts({ lease, exits: [blocked, paused], read: { comments: [] } }), { draft: true, local: true });
  const v = resumeVerdict(held);
  assert.deepEqual([v.writes, v.lost.paused, v.lost.action], [["remove"], true, "wait"]);
  assert.deepEqual([resumeVerdict(issueWith(held, { draft: false })).refuse.code, resumeVerdict(issueWith(held, { draft: false })).lost.paused], ["away", true]);
  // One lost with no record under its lease is no pause.
  assert.equal(resumeVerdict(issueWith(facts({ lease, read: { comments: [] } }), { draft: true, local: true })).lost.paused, false);
  assert.deepEqual(resumeNext({ issue: 7, repo: "acme/app", route: "local", outcome: "resumed", lost: v.lost }, { checkout: "/src/app" }).map((x) => x.command), ["pendulum serve --checkout /src/app", "pendulum wait 7 --repo acme/app"]);
});

test("#1492 a read GitHub refuses the command's token (403) is a token refusal, not one to try again; a rate limit is", () => {
  const saved = { repo: "o/r", file: "/home/u/.config/pendulum/tokens/o/r" };
  assert.equal(unreadRefusal("writers", { status: 403 }, saved).code, "token");
  assert.equal(unreadRefusal("writers", { status: 403, rateLimited: true }, saved).code, "unread");
  // A used-up limit says when it resets (#1782).
  const now = Date.now;
  Date.now = () => Date.parse("2026-01-05T17:50:00Z");
  try {
    const { reason } = unreadRefusal("writers", { status: 403, rateLimited: true, waitMs: 5 * 60_000 }, saved);
    assert.ok(reason.includes(clockText(Date.parse("2026-01-05T17:55:00Z"))));
  } finally {
    Date.now = now;
  }
});
