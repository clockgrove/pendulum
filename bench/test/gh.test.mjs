// bench/lib/gh.mjs: the HTTP status of a failed `gh api` call, read from the error body GitHub answered with (gh prints
// it on stdout), never from gh's stderr wording. The bodies are GitHub's as gh printed them; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ghStatus, nextPage } from "../lib/gh.mjs";

test("a failed gh api call's status is the error body's status field, the last page's under --slurp; 0 with no body", () => {
  assert.equal(ghStatus('{"message":"Not Found","documentation_url":"https://docs.github.com/rest/issues/issues#get-an-issue","status":"404"}\n'), 404);
  assert.equal(ghStatus('[[{"id":1}],{"message":"Validation Failed","status":"422"}]'), 422);
  assert.equal(ghStatus(""), 0);
  assert.equal(ghStatus("error connecting to api.github.com"), 0);
});

test("a list's next page is its Link's, or the one after a full page whose kept Link names none; a short page ends it", () => {
  const items = (n) => Array.from({ length: n }, (_, id) => ({ id }));
  const link = '<https://api.github.com/repositories/1/issues/2/comments?per_page=2&page=2>; rel="next", <https://api.github.com/repositories/1/issues/2/comments?per_page=2&page=4>; rel="last"';
  assert.equal(nextPage("repos/o/r/issues/2/comments?per_page=2", items(2), link), "https://api.github.com/repositories/1/issues/2/comments?per_page=2&page=2");
  assert.equal(nextPage("repos/o/r/issues/2/comments?per_page=2", items(2), null), "repos/o/r/issues/2/comments?per_page=2&page=2");
  assert.equal(nextPage("repos/o/r/actions/runs?per_page=2&page=2", { total_count: 4, workflow_runs: items(2) }, null), "repos/o/r/actions/runs?per_page=2&page=3");
  assert.equal(nextPage("repos/o/r/issues/2/comments?per_page=2", items(1), null), null);
  assert.equal(nextPage("https://api.github.com/repositories/1/issues?per_page=2&after=Y3Vyc29y&page=2", items(2), null), null);
  assert.equal(nextPage("repos/o/r/rules/branches/main", items(3), null), null);
  assert.equal(nextPage("repos/o/r/issues/2/comments?per_page=2", null, null), null);
});
