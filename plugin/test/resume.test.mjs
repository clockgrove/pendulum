// `pendulum resume` (lib/resume.mjs): its steps driven with GitHub's data as plain values, so the reads it makes, the
// refusals that write nothing, the writes and the read back are what these test; and the decision every pass makes
// (reconcile.mjs) on the facts a stop between its two writes leaves.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEASE_MS, reconcile } from "../scripts/lib/reconcile.mjs";
import { READ_BACK, resumeCounted, resumeSteps, resumeVerdict } from "../scripts/lib/resume.mjs";
import { blockMarker, setSelf } from "../scripts/lib/logic.mjs";

setSelf("pendulum-dev");
const ME = { login: "pendulum-dev", type: "User", id: 1 };
const NOW = Date.parse("2026-12-15T12:00:00Z");
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const blocked = { kind: "blocked", stage: "review", at: at(-30), cause: "work", reason: "validation red" };
/** A Blocked notice of Pendulum's own whose record names its way on. */
const notice = (next) => ({ id: 3, user: ME, html_url: "n", body: `<!-- pendulum:7:blocked:review:r1 -->\nBlocked (review): validation red.\n${blockMarker("work", 9, { stage: "review", reason: "validation red", next })}` });
/** Facts as readFacts returns them: an open Objective Blocked in review with its draft PR, plus what the case says. */
const facts = (more = {}) => ({ now: NOW, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false }, lease: null, exits: [blocked], ledger: { items: [], revisions: [], proofs: [] }, pr: { number: 9, state: "open", draft: true, head: "a".repeat(40), base: "clean", mergeableState: "clean", review: false, mergedAt: null }, holder: "local:host:1", go: null, goUnread: false, answered: null, merge: null, rebase: null, queue: false, reopened: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: 24 * 3600_000, read: { comments: [notice("work")] }, ...more });
const issueWith = (f, more) => ({ ...f, issue: { ...f.issue, ...more } });

/** Drive resumeSteps, answering each step from `answers` (a function of the step); returns the result and the steps made. */
function run(answers, opts = {}) {
  const made = [];
  const steps = resumeSteps(7, { repo: "acme/app", readBack: { tries: 3, pauseMs: 1000 }, ...opts });
  let r = steps.next();
  while (!r.done) {
    made.push(r.value);
    const a = answers(r.value);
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
