import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { UsageLimitReached } from "../scripts/lib/harness.mjs";
import { GitRefusal, gitIdentityKey } from "../scripts/lib/local.mjs";
import { stageFailed } from "../scripts/lib/stage.mjs";

async function failed(e, { stage = "work", reject = false } = {}) {
  const calls = [];
  const crash = await stageFailed(e, {
    stage, issue: 5, local: false, records: [], notify: "owner",
    block: async (fields) => {
      calls.push(fields);
      if (reject) throw new Error("write failed");
    },
    finish: async (exit) => calls.push(exit),
  });
  assert.equal(calls.length, 2);
  const [block, exit] = calls;
  assert.equal(exit, "blocked");
  return { block, crash };
}

test("a git identity refusal applies the stage's keyed setup Block before finishing", async () => {
  const { block, crash } = await failed(new GitRefusal("git-identity", "changed"), { stage: "review" });
  assert.equal(block.cause, "setup");
  assert.equal(block.key, gitIdentityKey("review", null));
  assert.equal(crash, false);
});

test("a refusal still finishes blocked when writing the Block fails", async () => {
  const { crash } = await failed(new GitRefusal("git-identity", "changed"), { reject: true });
  assert.equal(crash, false);
});

test("a usage limit with no account to move to leaves the Block on the original stage", async () => {
  const e = new UsageLimitReached({ harness: "claude", status: 429, type: "rate_limit" }, { since: 0, label: "work-1" });
  const { block, crash } = await failed(e);
  assert.equal(block.cause, "provider-quota");
  assert.equal(Object.hasOwn(block, "stage"), false);
  assert.equal(crash, false);
});

test("an unreachable host applies an outage Block without notifying anyone", async () => {
  const { block, crash } = await failed(Object.assign(new Error(), { code: "ENETUNREACH" }));
  assert.equal(block.stage, "outage");
  assert.equal(block.cause, "outage");
  assert.equal(block.notify, null);
  assert.equal(crash, false);
});

test("a crash applies a Pendulum Block and finishes before the stage rethrows", async () => {
  const { block, crash } = await failed(new Error("crash"));
  assert.equal(block.cause, "pendulum");
  assert.equal(block.stage, "crash");
  assert.equal(crash, true);
});
