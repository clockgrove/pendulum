// No Objective is left Running with no claim (#304): a serve stopped between its dispatch's Running label and the
// claim puts the Objective back to Queued, and a serve's tick takes a pendulum:local Objective that has been Running a
// few minutes with no claim and no stage anywhere as Queued again.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { actionStateOf, claimAside, claimBeat, claimHere, claimResumable, claimStart, holderId, machineIdentity, markOver, othersClaim, stopAfterMark, unroutedLine } from "../scripts/local.mjs";
import { CLAIM_FRESH_MS, HEARTBEAT_MS, localRouteEvent, routeMarkOf } from "../scripts/lib/local.mjs";
import { unclaimedDue, unclaimedLeft } from "../scripts/dispatch.mjs";
import { runningStint } from "../scripts/lib/relaunch.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";

const MIN = 60_000;
const source = (f) => readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8");
const me = holderId(machineIdentity());
const other = "otherbox:4242:abcdef:m0:b0";
const id = machineIdentity();
// This machine's earlier serve, its pid gone.
const deadHere = `${id.host}:999999:abcdef:${id.machine}:${id.boot}`;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const labels = (...names) => names.map((name) => ({ name }));

test("a stop between the Running mark and the claim puts the Objective back to Queued only with no claim on it: another loop's claim, or one that cannot be read, leaves it Running (#304, #310)", () => {
  // serve stopped while its dispatch marked the pick: the claim read then decides.
  assert.equal(stopAfterMark({ claim: null }), "unpick");
  assert.equal(stopAfterMark({ claim: { holder: other } }), null, "another loop picked it too and holds it");
  assert.equal(stopAfterMark(null), null, "unread: the next serve's tick settles it");
  // A start told to stop while it read its claim writes none; with no claim at all it puts the Objective back.
  assert.equal(claimStart({ held: null, others: false, stopping: true }), "unpick");
  assert.equal(claimStart({ held: { holder: me, fresh: false }, others: false, stopping: true }), "stop", "a claim there stays, for the loop that resumes it");
  assert.equal(claimStart({ held: { holder: other, fresh: true }, others: true, stopping: false }), "other");
  assert.equal(claimStart({ held: { holder: other, fresh: false }, others: true, stopping: false }), null, "a stale claim is taken");
  assert.equal(claimStart({ held: null, others: false, stopping: false }), null);
  const local = source("local.mjs");
  // The stop waits for the dispatch under way; a stopping dispatch's marked picks are settled before the exit.
  assert.match(local, /this\.stopOnSignals\(async \(\) => \{\n\s+await this\.dispatching;/);
  assert.match(local, /if \(!this\.stopping\) return r;\n\s+for \(const n of \[\.\.\.new Set\(marked\)\]\.filter\(\(x\) => !running\.has\(x\)\)\) \{\n\s+const c = await localClaim\(this\.repo, n, this\.opts\)\.then\(\(claim\) => \(\{ claim \}\), \(\) => null\);\n\s+if \(stopAfterMark\(c\) !== "unpick"\) \{[\s\S]*?continue;\n\s+\}\n\s+await this\.unpick\(n\)/);
  const claim = local.slice(local.indexOf("  async withClaim("));
  assert.match(claim, /if \(start === "other"\) \{\n\s+log\([^\n]*\n\s+return \{ exit: "skipped" \};\n\s+\}/);
  assert.match(claim, /if \(start\) \{\n\s+if \(start === "unpick" && onStop\) await onStop\(\)[^\n]*\n\s+return \{ exit: "skipped" \};\n\s+\}/);
  assert.ok(claim.indexOf("const start = claimStart(") < claim.indexOf("wrote = await writeClaim("), "no claim write once stopping");
  assert.match(local, /this\.withClaim\(issue, \(\) => this\.work\(issue, \{ wait, named \}\), \{ onStop: \(\) => this\.unpickStopped\(issue\), stint: true \}\)/);
});

test("serve's sweep: a pendulum:local Objective Running for minutes with no claim, no hold and no stage here is Queued again; a claim, a fresh Running label or a stage on this machine leaves it alone (#304)", () => {
  const now = Date.now();
  const base = { local: true, hold: null, claimed: false, since: new Date(now - 10 * MIN).toISOString(), now, held: false };
  assert.equal(unclaimedDue(base), true);
  assert.equal(unclaimedDue({ ...base, since: new Date(now - 5 * MIN).toISOString() }), true, "five minutes on GitHub's clock");
  assert.equal(unclaimedDue({ ...base, since: new Date(now - 5 * MIN + 1).toISOString() }), false);
  assert.equal(unclaimedDue({ ...base, hold: { state: "alive", holder: other } }), false, "another machine's live claim");
  assert.equal(unclaimedDue({ ...base, claimed: true }), false);
  assert.equal(unclaimedDue({ ...base, since: new Date(now - 2 * MIN).toISOString() }), false, "a Running label two minutes old");
  assert.equal(unclaimedDue({ ...base, held: true }), false, "one this loop is starting");
  assert.equal(unclaimedDue({ ...base, local: false }), false);
  assert.equal(unclaimedDue({ ...base, since: null }), false);
  // A stage of it on this machine is asked last (localLive), and the fresh read only once the timeline shows the stint.
  const dispatch = source("dispatch.mjs");
  assert.match(dispatch, /if \(localLive && unclaimedDue\(\{ local, hold, claimed: claimed\.has\(issue\.number\), since, now: githubNow\(\), held: !!localHeld\?\.\[issue\.number\] \}\) && !localLive\(issue\.number\)\) \{/);
  assert.match(dispatch, /const fresh = stint\.running && stint\.at === since \? await getIssue\(repo, n, opts\)\.catch\(\(\) => null\) : null;\n\s+const left = unclaimedLeft\(fresh\);\n\s+if \(left\) \{\n\s+const \{ why, others \} = left;[\s\S]*?continue;\n\s+\}\n\s+UNCLAIMED_SAID\.delete\(n\);/);
  // The fresh read: open, Running and in no other state is put back; anything else is left alone.
  assert.equal(unclaimedLeft({ state: "open", labels: labels("pendulum:objective", "pendulum:local", "pendulum:running") }), null);
  assert.deepEqual(unclaimedLeft({ state: "open", labels: labels("pendulum:objective", "pendulum:running", "pendulum:question") }), { why: "labelled pendulum:running and pendulum:question at once with no claim; left alone", others: ["pendulum:question"] });
  assert.match(unclaimedLeft({ state: "closed", labels: labels("pendulum:running") }).why, /GitHub no longer shows that stint/);
  assert.match(unclaimedLeft(null).why, /GitHub no longer shows that stint/);
});

test("serve's sweep: a listing older than GitHub never sweeps an Objective that has since left Running (#304 review)", () => {
  // The listing still shows Running; the timeline shows the label's removal and a Question since.
  const since = ago(40 * MIN);
  const ev = (event, name, at) => ({ event, label: { name }, actor: { login: "maintainer" }, created_at: at });
  const stint = runningStint([ev("labeled", "pendulum:running", since), ev("unlabeled", "pendulum:running", ago(5_000)), ev("labeled", "pendulum:question", ago(5_000))]);
  assert.ok(!(stint.running && stint.at === since), "no fresh read: the stint is over");
  assert.ok(unclaimedLeft(null));
});

test("a start or resume racing another loop: a changed stint before its write writes nothing; another name or a changed stint after it steps aside; an unread stint keeps the claim as its own; a resume's own claim stays resumable (#304, #310)", () => {
  assert.equal(claimAside({ mine: { holder: me }, holder: me, picked: "s1", after: "s1" }), null, "no other loop about: it starts");
  assert.deepEqual(claimAside({ mine: { holder: other }, holder: me, picked: "s1", after: "s1" }), { aside: "another local loop claimed it first" });
  assert.deepEqual(claimAside({ mine: null, holder: me, picked: "s1", after: "s1" }), { aside: "another local loop claimed it first" });
  assert.deepEqual(claimAside({ mine: { holder: me }, holder: me, picked: "s1", after: "s2" }), { aside: "its Running stint changed while this start claimed it (another loop queued or picked it again)" });
  assert.deepEqual(claimAside({ mine: { holder: me }, holder: me, picked: "s1", after: undefined }), { stay: true });
  const local = source("local.mjs");
  const claim = local.slice(local.indexOf("  async withClaim("));
  // The stint is read again just before the write: changed, no claim is written over the other loop's.
  assert.match(claim, /if \(stint && \(await stintNow\(\)\) !== picked\) \{\n[^\n]*no claim written`\);\n\s+return \{ exit: "skipped" \};\n\s+\}\n\s+let wrote;/);
  // The stint is read after the write only for a claim read back as this loop's.
  assert.match(claim, /const after = mine\?\.holder === this\.holder && stint \? await stintNow\(\)\.catch\(\(\) => undefined\) : picked;/);
  // Stepping aside takes back a claim its write created and that still names it; one it updated (its own, a resume's)
  // stays, never set aside for good, and this loop resumes it once stale.
  assert.match(claim, /await this\.cede\(issue, wrote, \{ own: !!held && \(held\.holder === this\.holder \|\| deadHereHolder\(held\.holder\)\) \}\);/);
  assert.match(local, /if \(!own\) \(this\.ceded \?\?= new Set\(\)\)\.add\(issue\);\n\s+if \(!wrote\?\.id \|\| wrote\.created_at !== wrote\.updated_at\) return;\n[^\n]*\n[^\n]*\n\s+if \(c && parseClaim\(c\.body\)\?\.holder === this\.holder\) await rest\(/);
  assert.equal(claimHere({ holder: me, fresh: false }, { holder: me, ceded: true }), false, "a claim it stepped aside from is another loop's under its name");
  assert.equal(claimHere({ holder: me, fresh: false }, { holder: me, ceded: false }), true);
  assert.equal(claimHere({ holder: deadHere, fresh: false }, { holder: me, ceded: true }), true, "only this loop's own name is set aside");
  assert.equal(claimResumable({ holder: me, fresh: false }, { holder: me, lapsed: false }), true);
  // An earlier serve of this machine, its process gone: its claim is this machine's to resume at once.
  assert.equal(othersClaim({ holder: deadHere }, me), false);
  assert.equal(claimResumable({ holder: deadHere, fresh: true }, { holder: me, lapsed: false }), true);
});

test("a heartbeat in flight when its stage ends is ended before the claim is dropped, and writes no claim back (#626); one that finds another live loop's claim writes nothing (#421)", async () => {
  const run = async ({ now, abort = false }) => {
    const stop = new AbortController();
    const did = [];
    let answer;
    const beat = claimBeat({ read: () => new Promise((ok, no) => (answer = { ok, no })), rewrite: async (c) => did.push(`rewrite ${c}`), write: async () => did.push("write"), after: async () => did.push("after"), holder: me, signal: stop.signal });
    if (abort) stop.abort();
    if (now instanceof Error) answer.no(now);
    else answer.ok(now);
    return { other: await beat, did };
  };
  // The stage ended while the beat read the claim: whatever the read says, nothing is written.
  assert.deepEqual(await run({ now: { holder: me, fresh: true, commentId: 5 }, abort: true }), { other: null, did: [] });
  assert.deepEqual(await run({ now: new Error("aborted"), abort: true }), { other: null, did: [] });
  // Another live loop's fresh claim: the stage ends, nothing written; a stale one, a dead loop's or an unread one is written over.
  assert.deepEqual(await run({ now: { holder: other, fresh: true, commentId: 5 } }), { other, did: [] });
  assert.deepEqual(await run({ now: { holder: other, fresh: false, commentId: 5 } }), { other: null, did: ["write", "after"] });
  assert.deepEqual(await run({ now: { holder: deadHere, fresh: true, commentId: 5 } }), { other: null, did: ["write", "after"] });
  assert.deepEqual(await run({ now: new Error("502") }), { other: null, did: ["write", "after"] });
  assert.deepEqual(await run({ now: { holder: me, fresh: true, commentId: 5 } }), { other: null, did: ["rewrite 5", "after"] }, "its own claim, rewritten in place");
  assert.ok(HEARTBEAT_MS < CLAIM_FRESH_MS, "a beat comes before a claim goes stale");
  const local = source("local.mjs");
  const claim = local.slice(local.indexOf("  async withClaim("));
  // Each beat's reads and network waits take the stop signal; the stage's end aborts the beat in flight and waits for it
  // before the claim is dropped, lapsed or kept.
  assert.match(claim, /const opts = \{ \.\.\.this\.opts, stopSignal: stop\.signal \};/);
  assert.match(claim, /read: \(\) => localClaim\(this\.repo, issue, opts\),/);
  assert.match(claim, /\} finally \{\n[^\n]*\n[^\n]*\n\s+clearInterval\(beat\);\n\s+stop\.abort\(\);\n\s+await beating;\n\s+this\.lost\?\.delete\(issue\);\n\s+const end = claimEnd\(/);
  // A beat that lost the claim ends this Objective's stage processes; the stage is then skipped, its claim the other loop's.
  assert.match(claim, /for \(const child of this\.children \|\| \[\]\) \{\n\s+if \(child\.issue !== issue\) continue;\n\s+child\.kill\("SIGTERM"\);\n\s+mark\.ended = true;/);
  assert.match(claim, /return lost && this\.lost\?\.get\(issue\)\?\.ended \? \{ exit: "skipped" \} : result;/);
  // The other loop's name the beat read: this loop's claim is lost, no beat after it, and the stage ends.
  assert.match(claim, /\}\);\n\s+if \(other\) \{\n\s+lost = other;\n\s+clearInterval\(beat\);\n[^\n]*\n[^\n]*\n\s+const mark = \{ ended: false \};\n\s+\(this\.lost \?\?= new Map\(\)\)\.set\(issue, mark\);\n\s+for \(const child of this\.children/);
});

test("serve: whether an Action runs Objectives is GitHub's workflow list's answer: a disabled or deleted pendulum.yml, or a whole list without it, is none, so this loop takes and labels the rest; an active one is the Action's; an unread or cut list is unknown and labels nothing (#455)", () => {
  const list = (state, total = null) => {
    const workflows = [{ id: 1, path: ".github/workflows/ci.yml", state: "active" }, ...(state ? [{ id: 2, path: ".github/workflows/pendulum.yml", state }] : [])];
    return { total_count: total ?? workflows.length, workflows };
  };
  assert.equal(actionStateOf(list("disabled_manually")), "none");
  assert.equal(actionStateOf(list("disabled_inactivity")), "none");
  assert.equal(actionStateOf(list("deleted")), "none");
  assert.equal(actionStateOf(list(null)), "none", "the whole list, with no Pendulum workflow");
  assert.equal(actionStateOf(list("active")), "live");
  assert.equal(actionStateOf(list(null, 140)), null, "a list cut short");
  assert.equal(actionStateOf(list("unknown_state")), null);
  assert.equal(actionStateOf(null), null, "a 403 for a token without Actions: read, or no answer");
  assert.equal(actionStateOf({ message: "Not Found" }), null);
  // Only a known "none" adopts the Objectives without pendulum:local.
  assert.match(source("local.mjs"), /const adopt = \(await this\.actionState\(\)\.catch\(\(\) => null\)\) === "none";/);
  assert.match(unroutedLine([7], "live"), /^1 queued Objective without pendulum:local \(#7\) is the Action's: its pendulum\.yml workflow is active\. To run one on this machine instead, add pendulum:local to it\. \(serve --all is for a repository whose Action should not run Objectives: with the Action active, both would race/);
  assert.doesNotMatch(unroutedLine([7], null), /is the Action's/, "nothing said that the read did not tell");
});

test("Pendulum's local-route mark names only this login's pendulum:local label on now: never one taken off since, never a person's; one the timeline does not show yet is written at a later heartbeat, a few tries at most; no login, no mark (#455 review)", () => {
  const mine = { login: "maintainer", type: "User" };
  const ev = (n, event, actor = mine) => ({ id: n, event, label: { name: "pendulum:local" }, actor });
  setSelf("maintainer");
  try {
    assert.deepEqual(localRouteEvent([ev(1, "labeled"), ev(2, "unlabeled"), ev(3, "labeled")]), { id: "3", mine: true });
    assert.equal(localRouteEvent([ev(1, "labeled"), ev(2, "unlabeled")]), null, "taken off since: no label on");
    assert.deepEqual(routeMarkOf([ev(99, "labeled")]), { id: "99" });
    // A person's label (by hand, under any login but Pendulum's) is never marked, and the backfill ends on it.
    const person = routeMarkOf([ev(1, "labeled"), ev(2, "unlabeled"), ev(3, "labeled", { login: "someone", type: "User" })]);
    assert.equal(person.person, true);
    assert.equal(markOver(person, 1), true);
    // A timeline that lags the label write shows no event yet: no mark now, tried again at the next heartbeats.
    const lag = routeMarkOf([]);
    assert.deepEqual([lag.id, lag.person, lag.why], [null, undefined, "the timeline does not show this login's pendulum:local label event yet"]);
    assert.deepEqual([1, 4, 5].map((tried) => markOver(lag, tried)), [false, false, true]);
    assert.equal(markOver({ id: "99", marked: true }, 1), true, "written once, then done");
  } finally {
    setSelf(null);
  }
  const route = source("lib/local.mjs");
  assert.match(route, /const to = routeMarkOf\(events\);\n\s+if \(!to\.id\) return to;/);
  assert.match(route, /if \(!selfLogin\(\)\) return \{ id: null, marked: false, why: "Pendulum's own login could not be read" \};\n\s+const events = await timeline\(/);
  // The loop that holds it writes the mark at the claim's start and each heartbeat (withClaim).
  const local = source("local.mjs");
  assert.match(local, /await this\.backfillMark\(issue\)\.catch\(/);
  assert.match(local, /after: \(\) => this\.backfillMark\(issue, opts\),/);
  assert.match(local, /if \(markOver\(r, tried\)\) \{\n\s+this\.unmarked\.delete\(issue\);/);
});
