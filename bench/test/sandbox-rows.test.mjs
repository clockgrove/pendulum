// bench/sandbox-check.mjs's decisions on what a harness start or a harness CLI answered (lib/sandbox-rows.mjs). No sandbox
// runs here: the refusals are the plugin's own GitRefusal, the stream a codex exec --json stream's lines.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { GitRefusal } from "../../plugin/scripts/lib/local.mjs";
import { codexStarted, refusedOnGitIdentity } from "../lib/sandbox-rows.mjs";

test("the replaced-.git row passes only on the .git identity refusal, never on another refusal of the start", () => {
  assert.equal(refusedOnGitIdentity(new GitRefusal("git-identity", ".git is not the one Pendulum cloned")), true);
  assert.equal(refusedOnGitIdentity(new GitRefusal("git-clear", "the clear failed")), false);
  assert.equal(refusedOnGitIdentity(null), false);
});

test("codex exec started a session when its stream holds a thread.started event, however the line is spaced", () => {
  assert.equal(codexStarted('warning: a line that is no JSON\n{ "type": "thread.started", "thread_id": "t1" }\n{"type":"turn.started"}\n'), true);
  assert.equal(codexStarted('{"type":"error","message":"\\"type\\":\\"thread.started\\""}\n'), false);
});
