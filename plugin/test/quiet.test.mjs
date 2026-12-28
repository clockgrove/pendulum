import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Local, SETTINGS_EVERY_MS } from "../scripts/local.mjs";
import { JSON_ACCEPT, ReadCache, readKey } from "../scripts/lib/github.mjs";
import { LastReads } from "../scripts/lib/quiet.mjs";
import { RATE_WINDOW_MS, TickReads, noteAnswer, pacedRound } from "../scripts/lib/tick-reads.mjs";

const API = "https://api.github.com/";
const OBJECTIVES = "repos/o/r/issues?state=open&labels=pendulum%3Aobjective&per_page=100";
const PULLS = "repos/o/r/pulls?state=open&per_page=100";
const label = "pendulum:objective";
const item = (number, more = {}) => ({ number, labels: [{ name: label }], comments: 1, updated_at: "a", ...more });
const issues = [item(1), item(2)];
const pulls = [{ number: 11, labels: [], draft: false, updated_at: "a", head: { ref: "pendulum/1" } }];
const answer = (path, etag, more = {}) => noteAnswer({ url: API + path, accept: JSON_ACCEPT, status: 200, headers: new Headers({ etag, ...more }), token: "t" });
const page = (list) => ({ etag: JSON.stringify(list), text: JSON.stringify(list) });

/** A tick that read the two listings and `paths`, as it is asked again. */
function lastTick(paths = []) {
  const reads = new TickReads();
  reads.during(() => {
    for (const [path, list] of [[OBJECTIVES, issues], [PULLS, pulls]]) answer(path, page(list).etag);
    for (const path of paths) answer(path, "e1");
  });
  reads.keepTexts(({ url }) => ({ [API + OBJECTIVES]: page(issues), [API + PULLS]: page(pulls) })[url]);
  return { reads, last: new LastReads(reads.pages, { repo: "o/r", label, size: 6 }) };
}

/** GitHub's answers now: `now` by path, every other page as it was; `asked` gets each path asked. */
const answers = (now = {}, asked = []) => async ({ url, etag }) => (asked.push(url.slice(API.length)), now[url.slice(API.length)] ?? { etag, text: "[]" });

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
  const own = ["repos/o/r/pulls/11", "repos/o/r/pulls/11/reviews?per_page=100", "repos/o/r/commits/abc/check-runs", "repos/o/r/issues?state=open&labels=ci-red", "repos/o/r/issues/9/comments", "repos/x/y/issues/1/comments"];
  const { last } = lastTick([...shown, ...own]);
  const asked = [];
  assert.equal(await last.changed(answers({}, asked), new Set()), false);
  assert.deepEqual(asked, [OBJECTIVES, PULLS, ...own]);
  assert.equal(await last.changed(answers({ [own[1]]: page([1]) }), new Set()), true, "a review the listings do not show");
  assert.equal(await last.changed(() => Promise.reject(new Error("unread")), new Set()), true);
  const after = [];
  assert.equal(await last.changed(answers({ [PULLS]: page([]) }, after), new Set()), true);
  assert.deepEqual(after, [OBJECTIVES, PULLS]);
});

test("#1755 a stage's edits of its own Objective are no change; anyone's of another Objective, or a label or comment on its own, is", async () => {
  const { last } = lastTick();
  const changed = (list) => last.changed(answers({ [OBJECTIVES]: page(list) }), new Set([1]));
  assert.equal(await changed([item(1, { updated_at: "b" }), item(2)]), false);
  assert.equal(await changed([item(1), item(2, { updated_at: "b" })]), true);
  assert.equal(await changed([item(1, { updated_at: "b", comments: 2 }), item(2)]), true);
  assert.equal(await changed([item(1, { updated_at: "b", labels: [] }), item(2)]), true);
});

test("#1755 a round grows only while the login's requests would run out before their reset, and never past it", () => {
  const [roundMs, now] = [30_000, RATE_WINDOW_MS];
  const at = (used, remaining, leftMs) => pacedRound([{ used, remaining, resetAt: now + leftMs }], { roundMs, now }).ms;
  const half = RATE_WINDOW_MS / 2;
  assert.deepEqual([at(2500, 2500, half), at(4000, 1000, half), at(5000, 0, half), at(5000, 0, -1)], [roundMs, 4 * roundMs, half, roundMs]);
});

/** One Objective paused here (`off`), on an outage unless it says otherwise. */
const paused = (off) => ({ offline: new Map([[2, { code: "ECONNRESET", since: Date.now(), origin: "https://lost.example", ...off }]]), outageDue: async () => !!off.over });

/** What a loop does now, `given` what its last whole tick left, `now` GitHub's answers, `room` its free slots. */
async function turn({ given = {}, now = {}, room = 0, running = [1], quota = {}, ago = 60_000, loop = {} } = {}) {
  const local = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", timelines: new ReadCache(), objectiveLabel: () => label, startHolds: () => ({}), limitHold: () => null, askAgain: answers(now), ...loop });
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
});

test("#1755 serve: with the login's requests running out a change waits; a stage's end and a start that may be ready do not", async () => {
  const quota = { "x-ratelimit-used": "4900", "x-ratelimit-remaining": "100" };
  const list = (more) => ({ [OBJECTIVES]: page([item(1), item(2, more)]) });
  const all = [{ now: list({ updated_at: "b" }) }, { given: { unsettled: true } }, { running: [] }, { now: list({ labels: [] }) }, { now: { [PULLS]: page([...pulls, { ...pulls[0], number: 12, head: { ref: "pendulum/2" } }]) } }];
  const got = [];
  for (const x of all) got.push(await turn({ quota, ...x }));
  assert.deepEqual(got, ["until", "until", "tick", "tick", "tick"]);
});
