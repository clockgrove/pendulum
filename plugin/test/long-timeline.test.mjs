// An issue with more events than GitHub shows a fine-grained token or an App (github.mjs issueTimeline).
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsCutAt, onlyBlockersUnseen, withLaterEvents } from "../scripts/lib/github.mjs";
import { Budget, timelineReads } from "../scripts/lib/report.mjs";

const start = Date.parse("2031-01-01T00:00:00Z");
/** Event `i` of an issue that gets two a second; only REST's answer names a commit. */
const event = (i) => ({ id: 9000 + i, event: "labeled", created_at: new Date(start + Math.floor(i / 2) * 1000).toISOString(), label: { name: `l${i}` } });
const shown = (n) => Array.from({ length: n }, (_, i) => ({ ...event(i), commit_url: null }));
const comment = (i) => ({ ...event(i), id: 1, event: "commented", label: undefined });
const ids = (events) => events.map((e) => e.id);

test("#1982: a timeline near GitHub's cut may lack every event from its last one on; comments do not count", () => {
  assert.equal(eventsCutAt(shown(310)), start + 154_000);
  assert.equal(eventsCutAt([...shown(120), ...Array.from({ length: 300 }, (_, i) => comment(i))]), null);
});

test("#1982: later events stand in their places, each once, two of one second in the order they were made", () => {
  const got = withLaterEvents([...shown(310), comment(316), comment(330)], [320, 313, 312, 311, 310, 309, 308].map(event));
  assert.deepEqual(ids(got), [...ids(shown(314)), 1, 9320, 1]);
});

test("#1982: an answer with errors is kept only when each is of a blocker the reader may not see", () => {
  const blocker = { type: "FORBIDDEN", path: ["repository", "issueOrPullRequest", "blocked_by_added", "nodes", 0, "blockingIssue"] };
  const verdict = (errors, data = {}) => onlyBlockersUnseen({ data, errors });
  assert.deepEqual([verdict([blocker]), verdict([blocker, { type: "RESOURCE_LIMITS_EXCEEDED" }]), verdict([]), verdict([blocker], null), onlyBlockersUnseen(undefined)], [true, false, false, false, false]);
});

test("#1982: the report and the status view read a long timeline's later events too, in their budget; a short one costs nothing more", () => {
  const read = (events, later) => {
    const budget = new Budget(10);
    const steps = timelineReads({ full: "o/r" }, 7, budget, "timelines");
    let got = steps.next();
    while (!got.done) got = steps.next(got.value.read === "later-events" ? later : { data: events.slice((got.value.page - 1) * 100, got.value.page * 100), link: got.value.page * 100 < events.length ? '<x?page=9>; rel="next"' : null });
    return [ids(got.value), budget.made];
  };
  assert.deepEqual(read(shown(310), [event(310)]), [ids(shown(311)), 5]);
  assert.deepEqual(read(shown(120), [event(120)]), [ids(shown(120)), 2]);
});
