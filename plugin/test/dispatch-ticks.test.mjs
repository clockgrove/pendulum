// The dispatcher's tick driven whole (dispatch.mjs dispatch) over two ticks against an in-memory GitHub
// (memory-github.mjs): what it reads, decides and writes, with the facts given as data and one write GitHub fails.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { RETRY } from "../scripts/lib/github.mjs";
import { marker } from "../scripts/lib/logic.mjs";
import { blockedBody } from "../scripts/lib/session.mjs";
import { exitsComment, leaseComment, tick, worldOf } from "./memory-github.mjs";

RETRY.sleep = async () => {};
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const writes = (world, from = 0) => world.calls.slice(from).filter((c) => c.method !== "GET" && !(c.path === "/graphql" && !/^(convert|mark|dequeue)/.test(c.op ?? "")));
/** A work stage's live lease on #7, held by another run's job since 10 minutes ago. */
const held = () => leaseComment(7, { holder: "run:99:work:7", route: "actions", action: "work", since: ago(10), renewed: Date.now() - 60_000 }, ago(10));

test("an outage Block its stage wrote under a lease still live is not relaunched: the lease stays and no second stage starts", async () => {
  const notice = { body: `${marker(7, "blocked", "outage:99-1")}\n${blockedBody({ issue: 7, stage: "outage", reason: "the network went away", cause: "outage", repo: { full: "o/r" } })}`, at: ago(1) };
  const record = exitsComment(7, [{ kind: "blocked", stage: "outage", cause: "outage", reason: "the network went away", at: ago(2) }], ago(2));
  const world = worldOf({ issues: [{ number: 7, labels: ["pendulum:objective", "pendulum:running"], comments: [held(), record, notice] }] });
  const lease = world.issues[0].comments[0].id;
  for (const n of [1, 2]) {
    const r = await tick(world);
    assert.deepEqual([r.relaunch, r.ready], [[], []], `tick ${n}`);
  }
  assert.deepEqual(world.issues[0].comments.map((c) => c.id).includes(lease), true, "its lease is still its holder's");
  assert.deepEqual(writes(world), []);
  assert.deepEqual(world.unhandled, []);
});

test("an Objective whose stage wrote a stopped record under a lease still live is not picked, and stays drawn as that stage", async () => {
  const record = exitsComment(7, [{ kind: "stopped", stage: "work", reason: "stopped", at: ago(2) }], ago(2));
  const world = worldOf({ issues: [{ number: 7, labels: ["pendulum:objective", "pendulum:running"], comments: [held(), record] }, { number: 8 }] });
  for (const n of [1, 2]) {
    const from = world.calls.length;
    const r = await tick(world, { max_concurrent: "2" });
    assert.deepEqual(r.ready, n === 1 ? [8] : [], `tick ${n}`);
    assert.deepEqual(writes(world, from).filter((c) => c.path.includes("/issues/7")), [], `tick ${n} writes nothing on #7`);
  }
  assert.deepEqual(world.issues[0].labels, ["pendulum:objective", "pendulum:running"]);
  assert.deepEqual(world.unhandled, []);
});

/** #7 stopped by a person (its Objective label off) while In review, its PR #70 ready and labelled for review. */
const stopped = (faults) =>
  worldOf({
    issues: [{ number: 7, labels: ["pendulum:in-review"], events: [{ event: "unlabeled", label: "pendulum:objective", at: ago(30) }], comments: [exitsComment(7, [{ kind: "delivered", stage: "work", pr: 70, at: ago(40) }], ago(40))] }],
    pulls: [{ number: 70, issue: 7, labels: ["pendulum:review-trigger"] }],
    faults,
  });

test("a stop GitHub refuses for good is made once: the state label comes off, and the next tick writes nothing", async () => {
  const world = stopped([{ op: "convertPullRequestToDraft", status: 403, times: 1000 }]);
  await tick(world);
  assert.deepEqual([world.issues[0].labels, world.pulls[0].labels, world.pulls[0].draft], [[], [], false]);
  const from = world.calls.length;
  await tick(world);
  assert.deepEqual(writes(world, from), []);
  assert.deepEqual(world.unhandled, []);
});

test("a stop with a step GitHub failed is not made again over a PR a person has marked ready since", async () => {
  const world = stopped([{ method: "DELETE", path: "/issues/70/labels/", status: 502, times: RETRY.tries }]);
  await tick(world);
  assert.equal(world.pulls[0].draft, true);
  world.pulls[0].draft = false;
  await tick(world);
  assert.equal(world.pulls[0].draft, false);
  assert.deepEqual(world.unhandled, []);
});
