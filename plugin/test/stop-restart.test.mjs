// `pendulum start`, `pendulum stop` and `pendulum restart` (lib/stop-restart.mjs): their steps driven with GitHub's data as plain values,
// so the refusals that write nothing, the restart's discards said before its write, and the read back are what these test.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { unwaitSteps } from "../scripts/lib/resume.mjs";
import { haltSteps } from "../scripts/lib/stop-restart.mjs";
import { marker, setSelf } from "../scripts/lib/logic.mjs";

setSelf("pendulum-dev");
const ME = { login: "pendulum-dev", type: "User", id: 1 };
const AT = "2026-12-15T11:30:00Z";
const plan = { id: 31, user: ME, html_url: "https://github.com/acme/app/issues/7#issuecomment-31", created_at: AT, updated_at: AT, body: `${marker(7, "plan")}\n1. Build it.` };
/** Facts as readFacts returns them: an open Objective Blocked in review with its draft PR and plan comment. */
const facts = (issue = {}) => ({ now: Date.parse("2026-12-15T12:00:00Z"), issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: false, ...issue }, lease: null, exits: [{ kind: "blocked", stage: "review", at: AT, cause: "work" }], ledger: null, pr: { number: 9, state: "open", draft: true, head: "a".repeat(40), base: "clean", review: false, mergedAt: null }, holder: "local:host:1", go: null, maxParts: 6, pauseMs: 86_400_000, read: { comments: [plan] } });

/** Drive haltSteps, answering each step from `answers`; returns the result and the steps made. */
function run(kind, answers, { check = false, sha = null, app = 42 } = {}) {
  const made = [];
  const steps = haltSteps(kind, 7, { repo: "acme/app", check, sha, readBack: { tries: 2, pauseMs: 1 } });
  let r = steps.next();
  while (!r.done) {
    made.push(r.value);
    r = steps.next(r.value.read === "app" ? app : r.value.read === "user" ? ME : answers(r.value));
  }
  return { result: r.value, made };
}

test("stop applies Draft with its PR in the merge queue, says the PR comes out of it, and names the resume back", () => {
  let reads = 0;
  const { result, made } = run("stop", (s) => (s.read === "facts" ? { url: "u", facts: facts(reads++ ? { draft: true } : {}) } : s.read === "permission" ? true : s.read === "queue" ? true : undefined));
  assert.deepEqual(made.filter((s) => s.write).map((s) => s.write), ["apply"]);
  assert.deepEqual([result.schema, result.outcome, result.exit, result.from.state, result.to.state], ["pendulum-stop/1", "stopped", 0, "Blocked", "Draft"]);
  assert.deepEqual([result.writes, result.pr], [[{ op: "add", label: "pendulum:draft" }], { number: 9, queued: true }]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum resume 7 --repo acme/app"]);
  // Its labels are set on the facts that show Draft, on a stop of one that is a draft already too, and on no refusal.
  assert.deepEqual(made.filter((s) => s.settle).map((s) => s.settle.issue.draft), [true]);
  const again = (may) => run("stop", (s) => (s.read === "facts" ? { url: "u", facts: facts({ draft: true }) } : s.read === "permission" ? may : undefined)).made.filter((s) => s.settle).length;
  assert.deepEqual([again(true), again(false)], [1, 0]);
});

test("restart names its PR, branch and plan comment before its one write, and a refusal writes nothing", () => {
  let reads = 0;
  const order = [];
  const { result, made } = run("restart", (s) => {
    order.push(s.show ? "show" : s.write ? `write:${s.write}` : `read:${s.read}`);
    if (s.read === "facts") return { url: "u", facts: facts(reads++ ? { restart: true } : {}) };
    if (s.read === "head") return "b".repeat(40);
    return s.read === "permission" ? true : s.read === "queue" ? false : undefined;
  });
  assert.deepEqual(result.discards, { pr: { number: 9, queued: false }, branch: { name: "pendulum/7", head: "b".repeat(40), restore: `gh api repos/acme/app/git/refs -f ref=refs/heads/pendulum/7-before-restart -f sha=${"b".repeat(40)}` }, plan: { id: 31, url: plan.html_url } });
  assert.deepEqual(order.slice(order.indexOf("show")), ["show", "write:label", "write:apply", "read:facts"], "the discards are said before anything is written");
  assert.deepEqual(made.find((s) => "show" in s).show, result.discards);
  assert.deepEqual([result.schema, result.outcome, result.exit, result.to.action], ["pendulum-restart/1", "restarted", 0, "restart"]);
  assert.deepEqual(result.next.map((x) => x.command), ["pendulum wait 7 --repo acme/app"]);

  const checked = run("restart", (s) => (s.read === "facts" ? { url: "u", facts: facts() } : s.read === "head" ? null : s.read === "permission" ? true : s.read === "queue" ? false : undefined), { check: true });
  assert.deepEqual([checked.result.outcome, checked.result.exit, checked.result.discards.branch, checked.made.some((s) => s.write)], ["checked", 0, null, false], "--check names the discards and writes nothing");

  const refused = run("restart", (s) => (s.read === "facts" ? { url: "u", facts: facts() } : s.read === "permission" ? false : undefined));
  assert.deepEqual([refused.result.outcome, refused.result.exit, refused.result.refused.code, refused.result.discards], ["refused", 1, "push", null]);
  assert.equal(refused.made.some((s) => s.write || "show" in s), false, "nothing written");
});

test("start takes Draft off only for a draft whose text people who can push vouch for, and names the blocker it then waits on", () => {
  const draft = (issue = {}) => ({ ...facts({ draft: true, ...issue }), exits: [], pr: null, read: { comments: [] } });
  const trusted = { ok: true, people: [["author", "pendulum-dev"]], sha: "s1" };
  const start = (trust, { first = draft(), pulls = [], blockers = [{ number: 3, state: "open", repo: "acme/app" }], ...how } = {}) => {
    let reads = 0;
    return run("start", (s) => (s.read === "facts" ? { url: "u", counted: { total_blocked_by: 1 }, facts: reads++ ? draft({ draft: false }) : first } : s.read === "permission" ? true : s.read === "trust" ? trust : s.read === "blockers" ? blockers : s.read === "pulls" ? pulls : s.read === "head" ? null : undefined), how);
  };
  const wrote = (r) => r.made.filter((s) => s.write).length;

  const started = start(trusted);
  assert.deepEqual([started.result.outcome, started.result.exit, started.result.writes], ["started", 0, [{ op: "remove", label: "pendulum:draft" }]]);
  assert.deepEqual([started.result.to.state, started.result.blockers.open, started.result.people], ["Waiting", ["#3"], [{ role: "author", login: "pendulum-dev" }]]);
  assert.deepEqual([start(trusted, { check: true }).result.outcome, wrote(start(trusted, { check: true }))], ["checked", 0]);

  const stranger = start({ ok: false, role: "author", reason: "its author cannot push" });
  assert.deepEqual([stranger.result.refused.code, stranger.result.exit, wrote(stranger)], ["trust", 1, 0]);
  const ran = start(trusted, { first: facts({ draft: true }) });
  assert.deepEqual([ran.result.refused.code, ran.result.next.map((x) => x.command), wrote(ran)], ["ran", ["pendulum resume 7 --repo acme/app"], 0], "one a stage has run on is resumed");

  const off = start(trusted, { first: facts() });
  assert.deepEqual([off.result.outcome, off.result.to.state, off.result.next.map((x) => x.command), wrote(off)], ["already", "Blocked", ["pendulum wait 7 --repo acme/app"], 0], "Draft off: its state as it is");

  const noApp = start(trusted, { app: null, check: true });
  assert.deepEqual([noApp.result.outcome, typeof noApp.result.runsUnread, started.result.runsUnread], ["checked", "string", null]);
  const seen = start(trusted, { app: null, pulls: [{ number: 9, state: "closed" }] });
  assert.deepEqual([seen.result.refused.code, seen.result.next[0].command, wrote(seen)], ["ran", "pendulum resume 7 --repo acme/app", 0], "its PR shows it ran, with no App id");

  const unread = start(trusted, { blockers: null }).result;
  assert.deepEqual([unread.blockers, typeof unread.blockersUnread, started.result.blockersUnread], [null, "string", null]);

  const changed = start(trusted, { sha: "s0" });
  assert.deepEqual([changed.result.refused.code, wrote(changed), start(trusted, { sha: "s1" }).result.outcome], ["changed", 0, "started"]);
});

test("#1712: a stop puts its reason on with Draft, on a draft too, and a start takes every reason off, a refused one costing nothing", () => {
  const stop = (on) => {
    let reads = 0;
    const steps = haltSteps("stop", 7, { repo: "acme/app", waiting: "waiting:art", readBack: { tries: 1, pauseMs: 1 } });
    const made = [];
    let r = steps.next();
    while (!r.done) {
      if (r.value.write) made.push(r.value.labels);
      r = steps.next(r.value.read === "app" ? 42 : r.value.read === "user" ? ME : r.value.read === "facts" ? { url: "u", facts: { ...facts(reads++ ? { draft: true } : { draft: on.includes("pendulum:draft") }), labels: on } } : r.value.read === "permission");
    }
    return [r.value.outcome, made];
  };
  assert.deepEqual(stop([]), ["stopped", [["pendulum:draft", "waiting:art"]]]);
  assert.deepEqual(stop(["pendulum:draft"]), ["already", [["waiting:art"]]]);
  assert.deepEqual(stop(["pendulum:draft", "waiting:art"]), ["already", []]);
  const off = [];
  const steps = unwaitSteps(["pendulum:local", "waiting:art", "waiting: a quiet moment"]);
  let r = steps.next();
  while (!r.done) {
    off.push(r.value.label);
    r = off.length === 1 ? steps.throw(new Error("HTTP 502")) : steps.next();
  }
  assert.deepEqual(off, ["waiting:art", "waiting: a quiet moment"]);
});
