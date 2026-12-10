import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "../src/commands/similar.mjs";

// No database: each case throws before any query, so the client is null.
test("notes similar: BAD_ARGS without --embedding", async () => {
  await assert.rejects(run(null, ["--k", "2"]), { code: "BAD_ARGS" });
});

test("notes similar: BAD_ARGS for an unknown option", async () => {
  await assert.rejects(run(null, ["--embedding", "1,2,3", "--near"]), { code: "BAD_ARGS" });
});
