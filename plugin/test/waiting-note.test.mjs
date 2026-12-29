import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { displaySteps } from "../scripts/lib/labels.mjs";
import { afterLabel, afterLabelsOf, phaseOf, unusedAfterLabels, waitingWrites } from "../scripts/lib/waiting-note.mjs";

const here = "o/r";
const own = (c) => c.user?.login === "pendulum";
const b39 = { number: 39, repo: here, state: "closed", title: "A", labels: ["pendulum:objective"], closedAt: "2026-12-20T17:00:05Z", stateReason: "completed" };
const b40 = { number: 40, repo: here, state: "open", title: "B", labels: ["pendulum:running"] };
const x7 = { number: 7, repo: "o/other", state: "open", title: "C", labels: [] };
const base = { number: 41, here, objectiveLabel: "pendulum:objective", zone: "UTC", own };
const as = (note) => [{ id: 5, user: { login: "pendulum" }, body: note.body }];

test("a waiting Objective's after-labels and its one comment follow its blockers and its start (#1550)", () => {
  assert.equal(afterLabel(x7, here), "pendulum:after:o-other-7");
  const long = { number: 12345, repo: `owner-${"x".repeat(30)}/repo-${"y".repeat(30)}` };
  const hashed = afterLabel(long, here);
  assert.ok(hashed.length <= 50 && hashed.endsWith("-12345"));
  assert.notEqual(hashed, afterLabel({ ...long, repo: `${long.repo}z` }, here));

  const w = waitingWrites({ ...base, state: "Waiting", blockedBy: [b39, b40, x7] });
  const writes = (labels, w) => [...displaySteps(base.number, labels, w.want, afterLabelsOf)];
  const [add, remove] = writes(["pendulum:after:39"], w);
  assert.deepEqual(add.labels, ["pendulum:after:40", "pendulum:after:o-other-7"]);
  assert.equal(remove.label, "pendulum:after:39");
  assert.equal(w.note.id, null);
  assert.equal(phaseOf(w.note.body), "waiting");
  for (const s of ["#39", "#40", "o/other#7", "Running", "merged"]) assert.ok(w.note.body.includes(s), s);

  // Unchanged: nothing written.
  const labels = ["pendulum:after:40", "pendulum:after:o-other-7"];
  const same = waitingWrites({ ...base, state: "Waiting", blockedBy: [b39, b40, x7], comments: as(w.note) });
  assert.deepEqual([writes(labels, same), same.note], [[], null]);
  // Blocked before it started is not a start; Running is, and the start stays through a later hold.
  const done = [b39, { ...b40, state: "closed" }, { ...x7, state: "closed" }];
  const blocked = waitingWrites({ ...base, state: "Blocked", blockedBy: done, comments: as(w.note) });
  assert.deepEqual([writes(labels, blocked).map((s) => s.label), blocked.note.id, phaseOf(blocked.note.body)], [labels, 5, "cleared"]);
  const started = waitingWrites({ ...base, state: "Running", blockedBy: done, comments: as(w.note) });
  assert.equal(phaseOf(started.note.body), "started");
  assert.equal(waitingWrites({ ...base, state: "Queued", blockedBy: done, comments: as(started.note) }).note, null);
  assert.equal(waitingWrites({ ...base, state: "stopped", comments: as(started.note) }).note, null);
  // Stopped or closed while waiting: every after-label off, the comment ended.
  const stopped = waitingWrites({ ...base, state: "stopped", comments: as(w.note) });
  assert.deepEqual([writes([...labels, "P1"], stopped).map((s) => s.label), stopped.note.id, phaseOf(stopped.note.body)], [labels, 5, "stopped"]);
  // Relations not read write nothing on a live one; a repository label nothing open carries is deleted.
  assert.deepEqual(waitingWrites({ ...base, state: "Waiting", blockedBy: undefined }), { want: null, note: null });
  assert.deepEqual(unusedAfterLabels([{ name: "P1" }, ...labels.map((name) => ({ name }))], [{ labels: [{ name: "pendulum:after:40" }] }]), ["pendulum:after:o-other-7"]);
});
