import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Local } from "../scripts/local.mjs";
import { repoOf } from "../scripts/lib/github.mjs";
import { markMasked } from "../scripts/lib/seal.mjs";

test("closed Objectives lose their checkout immediately and their private stage logs and sessions after 14 days (#1954)", async () => {
  const loop = Object.assign(Object.create(Local.prototype), { dev: mkdtempSync(join(tmpdir(), "clone-")), repo: repoOf("a/b") });
  const root = join(homedir(), ".config", "pendulum", "transcripts");
  const archives = () => existsSync(root) ? readdirSync(root) : [];
  const stage = (issue, name) => {
    const dir = join(loop.ws(issue), name);
    mkdirSync(join(dir, "transcript"), { recursive: true });
    writeFileSync(join(dir, "transcript", "session.jsonl"), JSON.stringify({ issue }));
    writeFileSync(join(dir, "stage.log"), String(issue));
    return dir;
  };
  const first = Date.UTC(2026, 0, 1);
  const day = 24 * 3600_000;
  stage(1, "usage-work-1");
  const work = stage(2, "usage-work-1");
  const review = stage(2, "usage-review-2");
  mkdirSync(join(loop.ws(2), "repo", "node_modules"), { recursive: true });
  symlinkSync(join(loop.ws(2), "repo"), join(work, "transcript", "link"));
  writeFileSync(join(work, "events.jsonl"), "1");
  markMasked(work, "events.jsonl");
  writeFileSync(join(review, "events.jsonl"), "2");
  await loop.cleanupClosed(new Map([[1, new Date(first).toISOString()], [2, new Date(first + day).toISOString()]]), first + day);
  assert.equal(existsSync(loop.ws(2)), false);
  assert.equal(archives().length, 2);

  // A folder that could not be removed whole is copied into the same archive at the next cleanup.
  writeFileSync(join(stage(2, "usage-work-1"), "events.jsonl"), "3");
  await loop.cleanupClosed(new Map([[2, new Date(first + day).toISOString()]]), first + 2 * day);
  assert.equal(archives().length, 2);

  await loop.cleanupClosed(new Map(), first + 14 * day);
  assert.equal(archives().length, 1);
  const kept = join(root, archives()[0]);
  assert.equal(statSync(kept).mode & 0o777, 0o700);
  assert.equal(existsSync(join(kept, "repo")), false);
  assert.equal(readFileSync(join(kept, "usage-work-1", "events.jsonl"), "utf8"), "1");
  assert.deepEqual(readdirSync(join(kept, "usage-work-1", "transcript")), ["session.jsonl"]);
  assert.equal(existsSync(join(kept, "usage-review-2", "events.jsonl")), false);
  assert.equal(readFileSync(join(kept, "usage-review-2", "stage.log"), "utf8"), "2");
  assert.equal(JSON.parse(readFileSync(join(kept, "usage-review-2", "transcript", "session.jsonl"))).issue, 2);
});
