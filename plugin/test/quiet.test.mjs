import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Local, SETTINGS_EVERY_MS } from "../scripts/local.mjs";
import { JSON_ACCEPT, ReadCache, graphql, readKey, rest, waitFacts, waitsQuery } from "../scripts/lib/github.mjs";
import { LastReads } from "../scripts/lib/quiet.mjs";
import { RATE_WINDOW_MS, TickReads, noteAnswer, noteMoment, noteWait, pacedRound, quotasOf } from "../scripts/lib/tick-reads.mjs";

const API = "https://api.github.com/";
const OBJECTIVES = "repos/o/r/issues?state=open&labels=pendulum%3Aobjective&per_page=100";
const PULLS = "repos/o/r/pulls?state=open&per_page=100";
const label = "pendulum:objective";
const item = (number, more = {}) => ({ number, labels: [{ name: label }], comments: 1, updated_at: "a", ...more });
const issues = [item(1), item(2)];
const pulls = [{ number: 11, labels: [], draft: false, updated_at: "a", head: { ref: "pendulum/1" } }];
const answer = (path, etag, more = {}) => noteAnswer({ url: API + path, accept: JSON_ACCEPT, status: 200, headers: new Headers({ etag, ...more }), token: "t" });
const page = (list) => ({ etag: JSON.stringify(list), text: JSON.stringify(list) });

/** A tick that read the two listings, `paths` and `waits` by GraphQL, as it is asked again. */
function lastTick(paths = [], waits = []) {
  const reads = new TickReads();
  reads.during(() => {
    for (const [path, list] of [[OBJECTIVES, issues], [PULLS, pulls]]) answer(path, page(list).etag);
    for (const path of paths) answer(path, "e1");
    waits.forEach(noteWait);
  });
  reads.keepTexts(({ url }) => ({ [API + OBJECTIVES]: page(issues), [API + PULLS]: page(pulls) })[url]);
  return { reads, last: new LastReads(reads, { repo: "o/r", label, size: 6 }) };
}

/** GitHub's answers now: `now` by path, every other page as it was; `asked` gets each path asked. */
const answers = (now = {}, asked = [], waits = async (all) => all.map((w) => w.facts)) => ({ page: async ({ url, etag }) => (asked.push(url.slice(API.length)), now[url.slice(API.length)] ?? { etag, text: "[]" }), waits });

test("a tick's pages: the first answer to each, a 304 as the page it was asked with, no refusal, and nothing read outside the tick", () => {
  const reads = new TickReads();
  reads.during(() => {
    answer("a", "e1");
    answer("a", "e2");
    noteAnswer({ url: "b", status: 304, sent: "kept", headers: new Headers() });
    noteAnswer({ url: "c", status: 404, headers: new Headers({ etag: "no" }) });
  });
  answer("d", "e1");
  assert.deepEqual([...reads.pages.values()].map((p) => p.etag), ["e1", "kept"]);
});

test("#1755 a quiet round asks the two listings and what they do not show, and a changed listing asks nothing more", async () => {
  const shown = ["repos/o/r/issues/1/comments?per_page=100", "repos/o/r/issues/11/timeline", "repos/o/r/pulls/11/comments", "repos/o/r/pulls?state=open&head=o%3Apendulum%2F1", "repos/o/r/issues/comments?since=x", "repos/o/r/issues?state=open&labels=pendulum%3Arunning"];
  const own = ["repos/o/r/pulls/11", "repos/o/r/pulls/11/reviews?per_page=100", "repos/o/r/commits/abc/check-runs", "repos/o/r/issues?state=open&labels=ci-red", "repos/o/r/issues/9/comments", "repos/o/r/issues/1/dependencies/blocked_by", "repos/x/y/issues/1/comments"];
  const { last } = lastTick([...shown, ...own]);
  const asked = [];
  assert.equal(await last.changed(answers({}, asked), new Set()), false);
  assert.deepEqual(asked, [OBJECTIVES, PULLS, ...own]);
  assert.equal(await last.changed(answers({ [own[1]]: page([1]) }), new Set()), true, "a review the listings do not show");
  assert.equal(await last.changed({ page: () => Promise.reject(new Error("unread")) }, new Set()), true);
  const after = [];
  assert.equal(await last.changed(answers({ [PULLS]: page([]) }, after), new Set()), true);
  assert.deepEqual(after, [OBJECTIVES, PULLS]);
});

const entry = { state: "AWAITING_CHECKS", position: 1, head: "abc" };
const pull = (number, facts) => ({ kind: "pull", repo: "o/r", number, facts });
const blocker = (repo, number) => ({ kind: "issue", repo, number, facts: { state: "open" } });

test("#1755 one request asks for the pull requests in the queue or with an open thread and the blockers elsewhere, and none is made without one", async () => {
  const idle = [pull(11, { queued: false, entry: null }), pull(12, { threads: { total: 2, open: 0 } }), blocker("O/r", 1)];
  const waits = [pull(13, { queued: true, entry }), pull(14, { threads: { total: 2, open: 1 } }), blocker("x/y", 1)];
  const requests = [];
  const ask = (change = {}) => answers({}, [], async (all) => (requests.push(all.map((w) => w.number)), all.map((w) => ({ ...w.facts, ...change[w.number] }))));
  assert.equal(await lastTick([], idle).last.changed(ask(), new Set()), false);
  assert.deepEqual(requests, []);
  const { last } = lastTick([], [...idle, ...waits]);
  const moved = [];
  for (const change of [{}, { 13: { queued: false, entry: null } }, { 13: { entry: { ...entry, position: 2 } } }, { 14: { threads: { total: 2, open: 0 } } }, { 1: { state: "closed" } }]) moved.push([await last.changed(ask(change), new Set()), await last.startReady(ask(change), new Set())]);
  assert.deepEqual(moved, [[false, false], [true, true], [true, false], [true, true], [true, true]]);
  assert.deepEqual(requests, Array(10).fill([13, 14, 1]));
  assert.equal(await last.changed(answers({}, [], () => Promise.reject(new Error("unread"))), new Set()), true);
});

test("#1755 a wait's first answer in a tick stands, but for what the tick wrote; its facts are asked by one query's variables", () => {
  const { reads } = lastTick([], [pull(13, { queued: false }), pull(13, { queued: true, entry }), { ...pull(14, { queued: false, entry: null }) }, { ...pull(14, { queued: true }), wrote: true }]);
  assert.deepEqual([...reads.waits.values()].map((w) => w.facts), [{ queued: false, entry }, { queued: true, entry: null }]);
  assert.deepEqual(waitsQuery([pull(13), blocker("x/y", 1)]).variables, { o0: "o", r0: "r", n0: 13, o1: "x", r1: "y", n1: 1 });
  const threads = (totalCount) => waitFacts("pull", { mergeQueueEntry: null, reviewThreads: { totalCount, nodes: [{ isResolved: true }, { isResolved: false }] } });
  assert.deepEqual([threads(2), threads(3).threads.open], [{ queued: false, entry: null, threads: { total: 2, open: 1 } }, null]);
});

test("#1755 a tick keeps the first moment to come at which time alone changes what it judged", () => {
  const reads = new TickReads();
  reads.during(() => [5, 30, 20, NaN, Infinity].forEach((at) => noteMoment(at, 10)));
  assert.equal(reads.until, 20);
});

test("#1755 a stage's edits of its own Objective are no change; anyone's of another Objective, or a label or comment on its own, is", async () => {
  const { last } = lastTick();
  const changed = (list) => last.changed(answers({ [OBJECTIVES]: page(list) }), new Set([1]));
  assert.equal(await changed([item(1, { updated_at: "b" }), item(2)]), false);
  assert.equal(await changed([item(1), item(2, { updated_at: "b" })]), true);
  assert.equal(await changed([item(1, { updated_at: "b", comments: 2 }), item(2)]), true);
  assert.equal(await changed([item(1, { updated_at: "b", labels: [] }), item(2)]), true);
});

test("#1755 the App's quota paces no tick: the login reads once it is used up", () => {
  const reads = new TickReads();
  const headers = new Headers(Object.entries({ used: 1, remaining: 0, reset: 9 }).map(([k, v]) => [`x-ratelimit-${k}`, String(v)]));
  reads.during(() => [true, false].forEach((spare) => noteAnswer({ url: "a", status: 200, headers, token: spare ? "app" : "login", spare })));
  assert.deepEqual(quotasOf(reads), [{ used: 1, remaining: 0, resetAt: 9000 }]);
});

test("#1755 a round grows only while the login's requests would run out before their reset, and never past it", () => {
  const [roundMs, now] = [30_000, RATE_WINDOW_MS];
  const at = (used, remaining, leftMs) => pacedRound([{ used, remaining, resetAt: now + leftMs }], { roundMs, now }).ms;
  const half = RATE_WINDOW_MS / 2;
  assert.deepEqual([at(2500, 2500, half), at(4000, 1000, half), at(5000, 0, half), at(5000, 0, -1)], [roundMs, 3 * roundMs, half, roundMs]);
  assert.ok(at(300, 4700, RATE_WINDOW_MS - 20_000) < 1.2 * roundMs, "a burst just after the reset is no pace");
});

test("#1755 with ticks put off, any change to an Objective that waits for a person, or to its pull request, may be its answer", async () => {
  const stopped = (state, more) => [item(1, { labels: [{ name: label }, { name: `pendulum:${state}` }], ...more }), item(2)];
  const reviews = "repos/o/r/pulls/11/reviews?per_page=100";
  const ready = async (state, now) => {
    const reads = new TickReads();
    const lists = { [OBJECTIVES]: page(stopped(state)), [PULLS]: page(pulls) };
    reads.during(() => [...Object.entries(lists).map(([path, x]) => [path, x.etag]), [reviews, "e1"]].forEach(([path, etag]) => answer(path, etag)));
    reads.keepTexts(({ url }) => lists[url.slice(API.length)]);
    return new LastReads(reads, { repo: "o/r", label, size: 6 }).startReady(answers(now), new Set());
  };
  const comment = (state) => ({ [OBJECTIVES]: page(stopped(state, { comments: 2, updated_at: "b" })) });
  const onPull = { [PULLS]: page([{ ...pulls[0], updated_at: "b" }]) };
  const review = { [reviews]: page([1]) };
  const got = [];
  for (const [state, now] of [["question", comment("question")], ["blocked", comment("blocked")], ["question", onPull], ["question", review], ["question", {}], ["running", comment("running")], ["running", onPull], ["running", review]]) got.push(await ready(state, now));
  assert.deepEqual(got, [true, true, true, true, false, false, false, false]);
});

test("#1755 a tick with a read GitHub gave no answer to is not settled; one GitHub refused or answered is", async () => {
  const real = globalThis.fetch;
  const tick = async (read, ...statuses) => {
    const reads = new TickReads();
    globalThis.fetch = async () => new Response("{}", { status: statuses.shift() });
    await reads.during(() => read().catch(() => {}));
    return reads.failed;
  };
  const once = { token: "t", deadlineAt: 0 };
  try {
    const got = [await tick(() => rest("repos/o/r/pulls/1", once), 502), await tick(() => graphql("query { viewer { login } }", {}, once), 502), await tick(() => rest("repos/o/r/pulls/1", once), 404), await tick(() => rest("repos/o/r/pulls/1", once), 200)];
    assert.deepEqual(got, [true, true, false, false]);
  } finally {
    globalThis.fetch = real;
  }
});

/** One Objective paused here (`off`), on an outage unless it says otherwise. */
const paused = (off) => ({ offline: new Map([[2, { code: "ECONNRESET", since: Date.now(), origin: "https://lost.example", ...off }]]), outageDue: async () => !!off.over });

/** What a loop does now, `given` what its last whole tick left, `now` GitHub's answers, `room` its free slots. */
async function turn({ given = {}, now = {}, room = 0, running = [1], quota = {}, ago = 60_000, loop = {} } = {}) {
  const local = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", timelines: new ReadCache(), objectiveLabel: () => label, startHolds: () => ({}), limitHold: () => null, askAgain: answers(now).page, ...loop });
  const { reads } = lastTick();
  reads.during(() => answer("x", "e", { "x-ratelimit-resource": "core", "x-ratelimit-used": "1", "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String((Date.now() + RATE_WINDOW_MS / 2) / 1000), ...quota }));
  for (const [path, list] of [[OBJECTIVES, issues], [PULLS, pulls]]) local.timelines.set(readKey(API + path, { token: "t" }), page(list));
  const was = local.wholeTick({ reads, began: Date.now() - ago, running: new Map([[1, null]]), forRoom: false, limited: [], until: Infinity, unsettled: false, ...given });
  const r = await local.tickOwed({ ...was, took: 1_000 }, { running: new Map(running.map((n) => [n, null])), slots: { left: () => room }, intervalMs: 30_000 });
  return r === "tick" ? r : Object.keys(r)[0];
}

test("#1755 serve: quiet until a change, a deadline, the settings interval, a stage's end or a slot for a start that waits", async () => {
  const waits = { forRoom: true };
  const all = [{}, { given: waits }, { now: { [PULLS]: page([]) } }, { given: { until: Date.now() } }, { ago: SETTINGS_EVERY_MS }, { running: [] }, { given: waits, room: 1 }];
  assert.deepEqual(await Promise.all(all.map(turn)), ["quiet", "quiet", "tick", "tick", "tick", "tick", "tick"]);
});

test("#1755 serve: an Objective paused here is quiet until its outage or its usage limit is over, or another account is free", async () => {
  const limit = (reset) => paused({ harness: "claude", reset });
  // Held on account "a", with automatic choice: "b" is free, or held too.
  const auto = (free) => ({ ...paused({ harness: "claude", reset: Date.now() + 60_000, hold: "a" }), auto: true, stillHeld: () => true, pausedOn: () => "a", autoAccount: () => ({ account: "b" }), holdOf: (key) => ({ key }), limitUntil: () => (free ? null : Date.now() + 60_000) });
  const all = [paused({}), paused({ over: true }), limit(Date.now() + 60_000), limit(Date.now()), auto(false), auto(true)];
  assert.deepEqual(await Promise.all(all.map((loop) => turn({ loop }))), ["quiet", "tick", "quiet", "tick", "quiet", "tick"]);
  // Its stage runs again, or it closed since.
  const over = limit(Date.now());
  const runs = { offline: new Map([[1, over.offline.get(2)]]) };
  assert.deepEqual([await turn({ loop: runs }), await turn({ loop: { ...over, listing: { issues: new Map([[1, {}]]) } } })], ["quiet", "quiet"]);
});

test("#1755 serve: with the login's requests running out a change waits; a stage's end and a start that may be ready do not", async () => {
  const quota = { "x-ratelimit-used": "4900", "x-ratelimit-remaining": "100" };
  const list = (more) => ({ [OBJECTIVES]: page([item(1), item(2, more)]) });
  const all = [{ now: list({ updated_at: "b" }) }, { given: { unsettled: true } }, { running: [] }, { now: list({ labels: [] }) }, { now: { [PULLS]: page([...pulls, { ...pulls[0], number: 12, head: { ref: "pendulum/2" } }]) } }];
  const got = [];
  for (const x of all) got.push(await turn({ quota, ...x }));
  assert.deepEqual(got, ["until", "until", "tick", "tick", "tick"]);
});

test("the end of a content hold wakes a tick even under request pacing", async () => {
  const quota = { "x-ratelimit-used": "4900", "x-ratelimit-remaining": "100" };
  assert.equal(await turn({ quota, given: { contentUntil: Date.now() } }), "tick");
});
