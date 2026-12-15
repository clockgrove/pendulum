// `pendulum resume` (lib/resume.mjs): its steps driven with GitHub's data as plain values, so the reads it makes, the
// refusals that write nothing, the writes and the read back are what these test; and the decision every pass makes
// (reconcile.mjs) on the facts a stop between its two writes leaves.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEASE_MS, exitRecord, exitsBody, factsOf, leaseBody, reconcile } from "../scripts/lib/reconcile.mjs";
import { READ_BACK, resumeCounted, resumeIO, resumeObjective, resumeSteps, resumeVerdict } from "../scripts/lib/resume.mjs";
import { blockMarker, pendulumAppId, selfLogin, setPendulumApp, setSelf } from "../scripts/lib/logic.mjs";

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
  assert.deepEqual(result.next.map((x) => x.command), ["gh issue edit 7 --repo acme/app --add-label pendulum:restart"]);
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
