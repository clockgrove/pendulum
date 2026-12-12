// #1127: when Pendulum updates an Objective's PR again with no merge between (GitHub's update-branch, or a send-back
// its worker rebases), one comment on the issue says so, edited in place at each later update and ended by the merge
// (updates.mjs). The count is Pendulum's own records on the PR since its first review; the steps are driven with
// GitHub's answers as plain values (fixtures/steps.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { setSelf } from "../scripts/lib/logic.mjs";
import { rebaseNotice } from "../scripts/lib/session.mjs";
import { orderNote, orderWaitOn, overlapMarker } from "../scripts/lib/overlap.mjs";
import { endUpdateSteps, updateLineRecord, updateSteps } from "../scripts/lib/updates.mjs";
import { stepsOf } from "./fixtures/steps.mjs";
import { SELF } from "./fixtures/merge-steps.mjs";

const ME = { login: SELF, type: "Bot" };
const T = (iso) => Date.parse(iso);
const sha = (c) => c.repeat(40);
/** Objective 40's PR #41, as on 12 December: first reviewed by Pendulum on 11 December, then updated again and again. */
const READY = "2026-12-11T13:48:41Z";
const pr = (head, state = "dirty") => ({ number: 41, head: { sha: head }, base: { ref: "main" }, mergeable_state: state });
/** A send-back notice on PR #41 by `user`, posted at `at`, after the merge order held it for `after`. */
const notice = (id, head, at, user = ME, after = null) => ({ id, user, created_at: at, body: rebaseNotice(40, pr(head), 0, 5, after) });

/** GitHub's answers to updateSteps' reads; a write answers with the comment as GitHub keeps it. */
const answers = ({ prComments = [], issueComments = [], ready = T(READY) }) => (s) => {
  if (s.read === "pr-comments") return prComments;
  if (s.read === "ready") return ready;
  if (s.read === "issue-comments") return issueComments;
  if (s.write) return { id: s.id ?? (s.write === "line" ? 900 : 500), user: ME, body: s.body };
  throw new Error(`unexpected step ${JSON.stringify(s)}`);
};
const lineWrite = (run) => run.asked.find((s) => s.write === "line") ?? null;

test("#1127: a PR updated twice with no merge carries the line with count 2; a third update edits the same line to 3; the merge ends it", async () => {
  setSelf(SELF);
  // Update 1: a send-back, once the merge order let it go: Pendulum's own overlap note had it wait for #50 (PR #51).
  const wait = orderNote({ issue: 40, prNumber: 41, head: sha("1"), hold: { on: 50, pr: 51, why: "conflict", files: ["src/store.mjs"] }, kind: "rebase", now: T("2026-12-11T14:00:00Z") });
  const waited = orderWaitOn([{ id: 7, user: ME, body: `${overlapMarker(40, wait.kind)}\n${wait.text}` }], 40);
  // One update since the first review: nothing on the issue.
  const n1 = notice(1, sha("1"), "2026-12-11T15:02:00Z", ME, waited);
  const one = await stepsOf(updateSteps({ issue: 40, prNumber: 41, posted: n1 }), answers({}));
  assert.deepEqual([one.value, lineWrite(one)], [{ count: 1 }, null]);

  // Update 2: GitHub's update-branch, recorded on the PR, and the line is made on the issue.
  const two = await stepsOf(updateSteps({ issue: 40, prNumber: 41, branchUpdate: { at: "2026-12-11T18:10:00Z", on: "behind", from: sha("2") } }), answers({ prComments: [n1] }));
  const record = two.asked.find((s) => s.write === "branch-updates");
  const made = lineWrite(two);
  assert.deepEqual([two.value.count, record.id, made.id], [2, null, null]);
  assert.deepEqual(updateLineRecord(made.body).updates.map((u) => [u.how, u.on, u.after]), [["rebase", "conflict", { issue: 50, pr: 51 }], ["update", "behind", null]]);

  // Update 3: another send-back. The same comment is edited, to 3.
  const onPr = [n1, { id: 500, user: ME, created_at: "2026-12-11T18:10:00Z", body: record.body }];
  const line = { id: 900, user: ME, created_at: "2026-12-11T18:10:00Z", body: made.body };
  const n3 = notice(3, sha("3"), "2026-12-12T09:30:00Z");
  const three = await stepsOf(updateSteps({ issue: 40, prNumber: 41, posted: n3 }), answers({ prComments: onPr, issueComments: [line] }));
  const edited = lineWrite(three);
  assert.deepEqual([edited.id, updateLineRecord(edited.body).count, updateLineRecord(edited.body).merged], [900, 3, null]);

  // The merge ends it: the same comment says it merged, with the count it had.
  const end = await stepsOf(endUpdateSteps({ issue: 40, prNumber: 41, mergedAt: "2026-12-12T22:00:00Z" }), answers({ issueComments: [{ ...line, body: edited.body }] }));
  const ended = lineWrite(end);
  assert.deepEqual([ended.id, updateLineRecord(ended.body).count, updateLineRecord(ended.body).merged, end.value], [900, 3, "2026-12-12T22:00:00Z", [41]]);
  // Ended, it is not ended again.
  const again = await stepsOf(endUpdateSteps({ issue: 40, prNumber: 41, mergedAt: "2026-12-12T22:00:00Z" }), answers({ issueComments: [{ ...line, body: ended.body }] }));
  assert.equal(lineWrite(again), null);
});

test("#1127: only Pendulum's own updates since its first review count: not one before it, nor a pasted notice", async () => {
  setSelf(SELF);
  const before = notice(1, sha("1"), "2026-12-11T12:00:00Z");
  const pasted = notice(2, sha("2"), "2026-12-11T16:00:00Z", { login: "someone", type: "User" });
  const mine = notice(3, sha("3"), "2026-12-11T17:00:00Z");
  const run = await stepsOf(updateSteps({ issue: 40, prNumber: 41, posted: mine }), answers({ prComments: [before, pasted] }));
  assert.deepEqual([run.value, lineWrite(run)], [{ count: 1 }, null]);
  // A PR Pendulum has not reviewed yet has no update that counts.
  const unready = await stepsOf(updateSteps({ issue: 40, prNumber: 41, posted: mine }), answers({ prComments: [before], ready: null }));
  assert.deepEqual(unready.value, { count: 0 });
});
