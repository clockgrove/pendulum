// bench/lib/gh.mjs: the HTTP status of a failed `gh api` call, read from the error body GitHub answered with (gh prints
// it on stdout), never from gh's stderr wording. The bodies are GitHub's as gh printed them; no network.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ghStatus } from "../lib/gh.mjs";

test("a failed gh api call's status is the error body's status field, the last page's under --slurp; 0 with no body", () => {
  assert.equal(ghStatus('{"message":"Not Found","documentation_url":"https://docs.github.com/rest/issues/issues#get-an-issue","status":"404"}\n'), 404);
  assert.equal(ghStatus('[[{"id":1}],{"message":"Validation Failed","status":"422"}]'), 422);
  assert.equal(ghStatus(""), 0);
  assert.equal(ghStatus("error connecting to api.github.com"), 0);
});
