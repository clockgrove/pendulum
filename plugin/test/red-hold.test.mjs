// Merges wait while the default branch is red (#1242, red-hold.mjs): the merge pass (session.mjs mergeSteps) driven with
// GitHub's answers as plain values, the open red issues and GitHub's record of the PR's references to them among them.
// What GitHub itself records as a reference (closingIssuesReferences, a CrossReferencedEvent) is its own: the pass
// decides on those records alone.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setSelf, setWriters } from "../scripts/lib/logic.mjs";
import { overlapMarker } from "../scripts/lib/overlap.mjs";
import { redLabelsVerdict } from "../scripts/doctor.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { HEAD, SELF, mergeOf } from "./fixtures/merge-steps.mjs";

const RED = ["ci-red", "nightly-red"];
/** Issue #40 says the default branch is red; PR #12 is Objective 2's. */
const red40 = [[{ number: 40, labels: ["ci-red"] }]];
/** GitHub's record of PR #12's references: the issues it closes, and per red issue the issues and PRs that cite it. */
const refs = (closes = [], cited = []) => ({ closes, cited: { 40: cited } });
/** Pendulum's merge-order note on Objective 2 saying it merges PR #12 at HEAD. */
const merging = { id: 21, user: { login: SELF, type: "Bot" }, created_at: "2026-12-14T09:00:00Z", updated_at: "2026-12-14T09:00:00Z", body: `${overlapMarker(2, `merging-2-${Date.parse("2026-12-14T09:00:00Z") / 1000}-12-${HEAD}`)}\nPendulum is merging it.` };

async function asSelf(fn) {
  setSelf(SELF);
  try {
    await fn();
  } finally {
    setSelf(null);
    setWriters(null, []);
  }
}

test("#1242: an open red issue the PR does not reference holds its enqueue: no merge call, the progress comment names the issue, and its merging note ends", async () => {
  await asSelf(async () => {
    assert.deepEqual(resolveInputs({ env: { PENDULUM_RED_LABELS: "ci-red, nightly-red" } }).redLabels, RED);
    const report = {};
    // PR #12 closes #7 and #40 is cited only by another PR (#33): neither references #40 for this PR.
    const held = await mergeOf({ redLabels: RED, report }, { reds: red40, "red-refs": refs([7], [33]), progress: null, "order-comments": [[merging]] });
    assert.deepEqual([held.value, held.names.includes("merge"), report.red], ["red-wait", false, [40]]);
    const said = held.asked.find((s) => s.write === "progress");
    assert.deepEqual([said.runId, said.line], ["red-40", report.reason]);
    // Its note no longer says Pendulum merges it, so the red's own fix never waits behind it in the merge order.
    assert.equal(held.asked.find((s) => s.write === "overlap").kind, "cleared-2");
  });
});

test("#1242: a PR that closes the red issue, or that it or its Objective cites, or whose Objective is the red issue, merges past it", async () => {
  await asSelf(async () => {
    for (const [why, answers] of [
      ["closes it", { reds: red40, "red-refs": refs([40]) }],
      ["the PR cites it", { reds: red40, "red-refs": refs([], [12]) }],
      ["the Objective cites it", { reds: red40, "red-refs": refs([], [2]) }],
      ["the Objective is it", { reds: [[{ number: 2, labels: ["ci-red"] }]], "red-refs": { closes: [], cited: {} } }],
    ]) {
      const pass = await mergeOf({ redLabels: RED }, answers);
      assert.deepEqual([pass.value, pass.names.includes("progress")], ["queued", false], why);
    }
  });
});

test("#1242: once the red issue closes the next pass enqueues it with no step of a person's; with no red labels nothing is read, as before", async () => {
  await asSelf(async () => {
    const closed = await mergeOf({ redLabels: RED }, { reds: [[]] });
    assert.deepEqual([closed.value, closed.names.includes("red-refs")], ["queued", false]);
    const off = await mergeOf({}, {});
    assert.deepEqual([off.value, off.names.includes("reds")], ["queued", false]);
    // Unreadable: nothing merges this pass, and the next reads again.
    assert.equal((await mergeOf({ redLabels: RED }, { reds: Object.assign(new Error("HTTP 502"), { status: 502 }) })).value, "pending");
  });
});

test("#1242: doctor names the red labels and each open red issue holding merges", () => {
  assert.equal(redLabelsVerdict({ labels: [] }).status, "PASS");
  assert.deepEqual([redLabelsVerdict({ labels: RED, red: [] }).status, redLabelsVerdict({ labels: RED, error: "HTTP 403" }).status], ["PASS", "WARN"]);
  const row = redLabelsVerdict({ labels: RED, red: [{ number: 40, labels: ["ci-red"] }] });
  assert.deepEqual([row.status, row.detail.includes("#40 (ci-red)"), row.fix.includes("close #40")], ["WARN", true, true]);
});
