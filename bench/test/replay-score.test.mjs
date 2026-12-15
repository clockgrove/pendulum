// review-replay.mjs's scoring (lib/replay-issue.mjs replayScore): a hit is read from the record Pendulum puts on each
// comment it posts (logic.mjs findingLine `entry`), never from the comment's words. Invented records; no model, no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { findingLine } from "../../plugin/scripts/lib/logic.mjs";
import { replayScore } from "../lib/replay-issue.mjs";

test("a defect is hit by the comment whose record names its entry; a comment that only names the entry in its words, or opens with 'no findings', is noise", () => {
  const record = { labels: { defects: [{ id: "d1", criteria: [1], evidence: "the export drops the header row" }] } };
  const comments = [
    { path: "src/export.mjs", line: 12, body: `${findingLine({ entry: "2" })}\nNo findings on the writer, but the header row is dropped.` },
    { path: "src/other.mjs", line: 3, body: "acceptance 2: the header row is dropped." },
    { path: "src/other.mjs", line: 9, body: "No findings here, but this loop never ends." },
  ];
  const s = replayScore(record, { comments });
  assert.deepEqual(s.detail, [{ defect: "d1", hit: true, by: ["src/export.mjs:12"] }]);
  assert.equal(s.noise, 2);
});
