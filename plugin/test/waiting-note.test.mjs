import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { afterLabel, unusedAfterLabels, waitingWrites } from "../scripts/lib/waiting-note.mjs";

const here = "o/r";
const own = (c) => c.user?.login === "pendulum";
const b39 = { number: 39, repo: here, state: "closed", title: "A", labels: ["pendulum:objective"], closedAt: "2026-12-20T17:00:05Z", stateReason: "completed" };
const b40 = { number: 40, repo: here, state: "open", title: "B", labels: ["pendulum:running"] };
const x7 = { number: 7, repo: "o/other", state: "open", title: "C", labels: [] };
const base = { number: 41, here, objectiveLabel: "pendulum:objective", zone: "UTC", own };

test("a waiting Objective gets one after-label per open blocker and one comment naming each blocker (#1550)", () => {
  assert.equal(afterLabel(x7, here), "pendulum:after:other-7");
  const w = waitingWrites({ ...base, state: "Waiting", labels: ["pendulum:after:39"], blockedBy: [b39, b40, x7] });
  assert.deepEqual(w.add, ["pendulum:after:40", "pendulum:after:other-7"]);
  assert.deepEqual(w.remove, ["pendulum:after:39"]);
  assert.equal(w.note.id, null);
  for (const s of ["#39", "#40", "o/other#7", "Running", "merged"]) assert.ok(w.note.body.includes(s), s);

  // Unchanged: nothing written. Started: the same comment is edited and the labels come off.
  const comments = [{ id: 5, user: { login: "pendulum" }, body: w.note.body }];
  const labels = ["pendulum:after:40", "pendulum:after:other-7"];
  assert.deepEqual(waitingWrites({ ...base, state: "Waiting", labels, blockedBy: [b39, b40, x7], comments }), { add: [], remove: [], note: null });
  const done = [b39, { ...b40, state: "closed" }, { ...x7, state: "closed" }];
  const started = waitingWrites({ ...base, state: "Running", labels, blockedBy: done, comments });
  assert.deepEqual(started.remove, labels);
  assert.equal(started.note.id, 5);
  assert.notEqual(started.note.body, w.note.body);
  // Relations not read write nothing; a label still carried elsewhere is kept.
  assert.deepEqual(waitingWrites({ ...base, state: "Waiting", labels, blockedBy: undefined }), { add: [], remove: [], note: null });
  assert.deepEqual(unusedAfterLabels(labels, [{ labels: [{ name: "pendulum:after:40" }] }]), ["pendulum:after:other-7"]);
});
