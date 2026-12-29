import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { canKeepReview, reviewDecision, reviewGuards } from "../scripts/lib/kept-review.mjs";
import { reviewerRequest } from "../scripts/review.mjs";

test("a kept review stands only for the same request, including the text of a maintainer's decision", () => {
  const ruleFiles = [{ path: "AGENTS.md", text: "rules" }];
  const entries = [{ id: "1", text: "B" }];
  const guards = (body, ruleBase) => reviewGuards({
    inputs: { reviewerHarness: "codex", reviewerModel: "m", reviewerEffort: "high", reviewPolicy: "all" },
    pr: 7, read: { head: "a".repeat(40), scope: {}, reviewDiff: "+1" }, ruleFiles,
    issueData: { title: "T", body: "B" },
    decisions: [{ key: "comment:1", author: "owner", at: "2026-01-01T00:00:00Z", body }],
  }, reviewerRequest({ ruleFiles, ruleBase, harness: "codex" }, entries).compare);
  const base = "b".repeat(40);
  const kept = { guards: guards("one", base), structured: { acceptance: [{ entry: "1", met: true }] } };
  assert.equal(reviewDecision(kept, guards("one", base), entries).post, true);
  assert.equal(reviewDecision(kept, guards("one", "c".repeat(40)), entries).post, true);
  assert.equal(reviewDecision(kept, guards("two", base), entries).post, false);
});

test("a review that judged none of the requested entries must run again", () => {
  assert.equal(canKeepReview({ acceptance: [{ entry: "B", met: true }] }, [{ id: "A" }]), false);
});
