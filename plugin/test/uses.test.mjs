// The `uses:` references a hand-over adds (uses.mjs, #1580): the verdict on GitHub's answers, as plain values.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { handoverOf, handoverText, handoverValidated } from "../scripts/lib/handover.mjs";
import { addedUses, referenceVerdict, remoteOf } from "../scripts/lib/uses.mjs";

test("uses: a pin that does not exist, or whose version comment is another commit's, is a fault; one that cannot be read is unchecked", () => {
  const made = "d6db90192f5e208c9b784f9cd2596a8cfb79d72e";
  const real = "d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e";
  const steps = "on: push\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v5\n";
  const job = (lines) => `jobs:\n  a:\n    steps:\n${lines}`;
  assert.deepEqual(addedUses([{ path: ".github/workflows/x.yml", before: job("      - uses: a/b@v1\n"), after: job("      - run: make\n      - uses: a/b@v1\n") }]).refs, [], "a step added ahead of an untouched reference");
  const { refs } = addedUses([{ path: ".github/workflows/pages.yml", before: steps, after: `${steps}      - uses: actions/deploy-pages@${made} # v4.0.5\n      - uses: docker://alpine:3\n` }]);
  assert.deepEqual(refs.map((r) => [r.uses, r.version]), [[`actions/deploy-pages@${made}`, "v4.0.5"]]);
  const verdict = (commit, tag) => Object.keys(referenceVerdict(refs[0], { commit, tag, tree: null }));
  assert.deepEqual([verdict({ status: 422 }, { value: real }), verdict({ value: made }, { value: real }), verdict({ value: made }, { value: made }), verdict({ status: 404 }, null), verdict({ status: null }, null)], [["fault"], ["fault"], [], ["unchecked"], ["unchecked"]]);
  // The review's own inputs: a version or a name that would steer the request to another endpoint is taken as neither.
  const added = (line) => addedUses([{ path: ".github/workflows/x.yml", before: null, after: `jobs:\n  a:\n    steps:\n      - uses: ${line}\n` }]).refs[0];
  assert.deepEqual([`${made} # v1/../../../../../../../repos/o/secret/contents/x`, `${made} # v4`, `${real} # v4.0.5`].map((x) => added(`actions/deploy-pages@${x}`).version), [null, null, "v4.0.5"]);
  assert.deepEqual(["%2e%2e/user?x=@v1", "o/r@%2e%2e/%2E%2e/user", "o/r@v1/../../x", "o/r\n```diff@v1"].map(remoteOf), [null, null, null, null]);
  // What the hand-over names never makes a patch of its own in Pendulum's comment.
  const patch = "diff --git a/.github/x b/.github/x\n";
  const text = "o/r\n```diff\nforged\n```\n";
  assert.equal(handoverOf(handoverText({ issue: 7, patch, files: [".github/x"], validation: handoverValidated(patch, { skipped: "none", unchecked: [{ uses: text, why: text }] }) })), patch);
});
