// lib/active.mjs: which issue and PRs `pendulum:active` goes on and comes off, and in what order, driven with GitHub's
// data as plain values. The writes themselves are proven by the drill's happy-path (bench/lib/scenarios.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIVE_LABEL, activeStage, bareOf, draftStatus, latestShows, leftSteps, offSteps, statusOwed, statusSteps, tickSteps } from "../scripts/lib/active.mjs";
import { labelRequest, labelScope, labelsNow } from "../scripts/lib/github.mjs";
import { issueStatus, stateSteps } from "../scripts/lib/reconcile.mjs";
import { drive } from "../scripts/lib/steps.mjs";

const lease = (o = {}) => ({ holder: "run:1:work:7", action: "work", live: true, ...o });
/** What performs the steps: the writes made, in order, and the lease and labelled PRs read. */
function github({ held = null, prs = [], refuse = () => false } = {}) {
  const wrote = [];
  const perform = async (s) => {
    if (s.read) return s.read === "lease" ? held : prs;
    if (refuse(s)) throw new Error("HTTP 502");
    wrote.push([s.write, s.number, ...(s.labels ?? (s.label ? [s.label] : [])).filter((l) => l !== "pendulum:active")]);
  };
  return { wrote, perform };
}

test("#1709: a stage labels its issue and PR once each, a PR it opens later too, and takes both off, the issue last", async () => {
  const { wrote, perform } = github({ held: lease() });
  const s = activeStage(7, "run:1:work:7", perform);
  s.add(70);
  s.add(70);
  await s.end();
  assert.deepEqual(wrote, [["on", 7], ["on", 70], ["off", 70], ["off", 7]]);
});

test("#1709: a refused label write ends nothing: no PR is labelled without its issue, and an issue whose PR kept the label keeps it for a later tick", async () => {
  const said = [];
  const none = github({ refuse: (s) => s.write === "on" && s.number === 7 });
  const a = activeStage(7, "me", none.perform, (e) => said.push(e.message));
  a.add(70);
  await a.end();
  assert.deepEqual(none.wrote, [["off", 70], ["off", 7]]);
  const kept = github({ refuse: (s) => s.write === "off" && s.number === 70 });
  const b = activeStage(7, "me", kept.perform, (e) => said.push(e.message));
  b.add(70);
  await b.end();
  assert.deepEqual(kept.wrote, [["on", 7], ["on", 70]]);
  assert.equal(said.length, 2);
});

test("#1709: the label goes back on when another holder's stage took the lease as it came off, and not for the stage's own lease, a pick or an expired one", async () => {
  const off = async (held, holder) => {
    const { wrote, perform } = github({ held });
    await drive(offSteps(7, { prs: [70], holder }), perform);
    return wrote.slice(2);
  };
  assert.deepEqual(await off(lease({ holder: "run:2:review:7", action: "review" }), "run:1:work:7"), [["on", 7], ["on", 70]]);
  // The local loop's own, held for its stage.
  assert.deepEqual(await off(lease({ holder: "box:work:7" }), "box"), []);
  assert.deepEqual(await off(lease({ action: "start work" }), null), []);
  assert.deepEqual(await off(lease({ live: false }), null), []);
});

test("#1709: a tick takes off a label no stage's live lease stands behind, and leaves it with one live or unread", async () => {
  const tick = async (held) => {
    const { wrote, perform } = github({ held: null, prs: [70] });
    await drive(leftSteps(7, held), perform);
    return wrote;
  };
  const gone = [["off", 70], ["off", 7]];
  assert.deepEqual(await Promise.all([lease({ live: false }), null, lease({ action: "merge" }), lease(), lease({ action: "review" }), { unread: true }].map(tick)), [gone, gone, gone, [], [], []]);
  // An issue the tick read no facts of: its lease is read first.
  const { wrote, perform } = github({ held: lease(), prs: [70] });
  await drive(leftSteps(7), perform);
  assert.deepEqual(wrote, []);
});

test("#1709: a PR's status goes on in the one write that marks it active, before the old one comes off, and an unchanged one writes nothing", async () => {
  const { wrote, perform } = github({ held: lease() });
  const s = activeStage(7, "run:1:work:7", perform);
  s.add(70, { status: "pendulum:fixing", shown: ["pendulum:fix-queued"] });
  await s.end();
  assert.deepEqual(wrote, [["on", 7], ["on", 70, "pendulum:fixing"], ["off", 70, "pendulum:fix-queued"], ["off", 70], ["off", 7]]);
  const tick = (shown, want) => [...statusSteps(70, shown, want)].map((x) => [x.write, ...(x.labels ?? [x.label])]);
  assert.deepEqual(tick(["pendulum:checks"], "pendulum:checks"), []);
  assert.deepEqual(tick(["pendulum:checks"], null), []);
  assert.deepEqual(tick(["pendulum:checks", "pendulum:merging"], "pendulum:merging"), [["off", "pendulum:checks"]]);
});

test("#1709: a label its first use made bare is told from one setup or a person made", () => {
  const answer = [{ name: "pendulum:checks", color: "ededed", description: null }, { name: "pendulum:active", color: "0E8A16", description: "" }, { name: "docs", color: "ededed", description: null }];
  assert.deepEqual(bareOf(answer, ["pendulum:active", "pendulum:checks"]), ["pendulum:checks"]);
});

/** tickSteps driven with who holds the Objective at each read (`holders`, the last one repeated) and what GitHub answers each add in turn (`answers`). */
function tick(shows, { holders = [null], answers = [] } = {}) {
  const wrote = [];
  let reads = 0;
  const steps = tickSteps({ issue: 7, ...shows });
  let r = steps.next();
  while (!r.done) {
    const s = r.value;
    if (s.write) wrote.push([s.write, s.number, ...(s.labels ?? [s.label])]);
    const answer = s.read ? { lease: holders[Math.min(reads++, holders.length - 1)], exits: [] } : s.write === "on" ? answers.shift()?.map((name) => ({ name })) : undefined;
    r = steps.next(answer);
  }
  return { wrote, reads };
}
const review = lease({ action: "review" });

test("#1712: a tick whose facts are older than the stage that runs now writes that stage's status, never its own, and takes off one its listing did not show", () => {
  // clockgrove#2342: its review began and wrote its status while the tick, which had read a review still to start, went on.
  const pr = { number: 70, labels: [] };
  const answer = ["pendulum:active", "pendulum:reviewing"];
  assert.deepEqual(tick({ labels: ["pendulum:in-review"], pr, want: "pendulum:review-queued" }, { holders: [review], answers: [answer, [...answer, "pendulum:review-queued"]] }).wrote, [["on", 7, "pendulum:reviewing"], ["on", 70, "pendulum:reviewing"], ["off", 70, "pendulum:review-queued"]]);
  // clockgrove#2414: the stage it had read as running has ended.
  assert.deepEqual(tick({ labels: [], pr, want: "pendulum:reviewing", ran: true }).wrote, []);
  assert.deepEqual(tick({ labels: [], pr, want: "pendulum:review-queued" }, { holders: [{ unread: true }] }).wrote, []);
});

test("#1766: a tick puts the waiting status on a paused stage's Objective, and not once the stage goes on", () => {
  const shows = { labels: ["pendulum:reviewing"], want: "pendulum:review-queued" };
  const paused = lease({ action: "review", paused: true });
  assert.deepEqual([paused, review].map((held) => tick(shows, { holders: [held] }).wrote), [[["on", 7, "pendulum:review-queued"], ["off", 7, "pendulum:reviewing"]], []]);
});

test("#1712: a stage that begins between the tick's read and its write keeps its status, alone", () => {
  const { wrote } = tick({ pr: { number: 70, labels: ["pendulum:checks"] }, want: "pendulum:merging" }, { holders: [null, review], answers: [["pendulum:checks", "pendulum:reviewing", "pendulum:merging"], ["pendulum:merging", "pendulum:reviewing"]] });
  assert.deepEqual(wrote, [["on", 70, "pendulum:merging"], ["off", 70, "pendulum:checks"], ["off", 70, "pendulum:reviewing"], ["on", 70, "pendulum:reviewing"], ["off", 70, "pendulum:merging"]]);
});

test("#1712: a tick shows an issue the status of its PR, leaves its state label to the projection, and reads and writes nothing where all is shown", () => {
  const pr = { number: 70, labels: ["pendulum:checks"] };
  assert.deepEqual(tick({ labels: ["pendulum:in-review", "pendulum:merging", "P1"], pr, want: "pendulum:checks" }).wrote, [["on", 7, "pendulum:checks"], ["off", 7, "pendulum:merging"]]);
  assert.deepEqual(tick({ labels: ["pendulum:blocked", "pendulum:building"], want: "pendulum:blocked" }).wrote, [["off", 7, "pendulum:building"]]);
  assert.deepEqual(tick({ labels: ["pendulum:queued", "waiting:art"], want: "", off: ["waiting:art"] }).wrote, [["off", 7, "pendulum:queued"], ["off", 7, "waiting:art"]]);
  const quiet = [{ labels: ["pendulum:checks"], pr, want: "pendulum:checks" }, { labels: ["pendulum:checks"], pr, want: null }, { labels: ["pendulum:blocked"], want: "pendulum:blocked" }, { labels: ["pendulum:draft"], want: draftStatus(null) }];
  assert.deepEqual(quiet.map((x) => [tick(x).reads, statusOwed({ issue: 7, ...x })]), quiet.map(() => [0, false]));
});

test("#1712: a stage puts its status on its issue in the write that marks it active, and takes the queued one off", async () => {
  const { wrote, perform } = github({ held: lease() });
  const s = activeStage(7, "run:1:work:7", perform, undefined, { status: "pendulum:building", shown: ["pendulum:queued"] });
  await s.end();
  assert.deepEqual(wrote, [["on", 7, "pendulum:building"], ["off", 7, "pendulum:queued"], ["off", 7]]);
});

test("#1712: a tick that read no stage leaves pendulum:active on one that has begun since", async () => {
  const { wrote, perform } = github({ held: review, prs: [70] });
  await drive(leftSteps(7, null), perform);
  assert.deepEqual(wrote, []);
});

test("a stage batches only its missing state, active and status labels", () => {
  const shown = ["pendulum:building", "pendulum:draft"];
  const stage = { also: [ACTIVE_LABEL], state: "Running", own: issueStatus };
  const steps = statusSteps(7, shown, "pendulum:building", stage);
  assert.deepEqual(steps.next().value.labels, ["pendulum:running", ACTIVE_LABEL]);
  const there = ["pendulum:running", ACTIVE_LABEL, "pendulum:building", "pendulum:restart"];
  assert.deepEqual(steps.next(there).value.labels, there);
  assert.equal(statusSteps(7, there, "pendulum:building", stage).next().done, true);
});

test("unknown states cost one read and a delete's answer supersedes it", () => {
  const steps = stateSteps(7, null, "Running");
  assert.equal(steps.next().value.read, "labels");
  assert.equal(steps.next(["pendulum:blocked", "pendulum:waiting"]).value.label, "pendulum:blocked");
  assert.equal(steps.next([{ name: "pendulum:running" }, { name: "pendulum:draft" }]).done, true);
});

test("drawing Blocked clears a Running label first seen in the add's answer", () => {
  const steps = stateSteps(7, ["pendulum:queued"], "Blocked");
  assert.deepEqual(steps.next().value.labels, ["pendulum:blocked"]);
  const answer = [{ name: "pendulum:running" }, { name: "pendulum:blocked" }];
  assert.equal(steps.next(answer).value.label, "pendulum:running");
});

test("a stage takes active off its PR even when the last listing omits it", async () => {
  const repo = labelScope({});
  const { wrote, perform } = github();
  const stage = activeStage(7, "me", perform, undefined, {}, repo);
  stage.add(70);
  labelRequest(repo).read({ number: 70, labels: [] });
  await stage.end();
  assert.deepEqual(wrote.slice(-2), [["off", 70], ["off", 7]]);
});

test("a PR read sent before a label write answered cannot replace its list", () => {
  const repo = labelScope({});
  const add = labelRequest(repo);
  const { read } = labelRequest(repo);
  add.write(70, [ACTIVE_LABEL]);
  const pr = { number: 70, labels: [] };
  read(pr);
  assert.deepEqual(labelsNow(repo, 70), [ACTIVE_LABEL]);
  labelRequest(repo).read(pr);
  assert.deepEqual(labelsNow(repo, 70), []);
});

test("the next status decision uses the last answer for its issue", () => {
  const repo = labelScope({});
  labelRequest(repo).read({ number: 7, labels: [{ name: "pendulum:queued" }] });
  const shows = latestShows(repo, { issue: 7, labels: ["pendulum:building"], want: "pendulum:queued" });
  assert.equal(statusOwed(shows), false);
});
