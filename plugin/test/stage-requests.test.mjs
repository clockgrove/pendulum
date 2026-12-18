import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sayRequestLine } from "../scripts/lib/handoff.mjs";
import { REQUEST_WATCH, watcherPlan } from "../scripts/lib/stage-requests.mjs";

const ID = "0123456789abcdef";

test("#1384 the request watcher says ready, then a line for a request renamed in, and ends when its stdin does", async () => {
  const root = mkdtempSync(join(tmpdir(), "pendulum-watch-"));
  const [a, b] = [join(root, "a"), join(root, "b")];
  mkdirSync(a);
  mkdirSync(b);
  const child = spawn(process.execPath, ["-e", REQUEST_WATCH, a, b], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = [];
  let more = null;
  child.stdout.on("data", (d) => {
    lines.push(...String(d).split("\n").filter(Boolean));
    more?.();
  });
  const until = (n) => new Promise((res) => (lines.length >= n ? res() : (more = () => lines.length >= n && res())));
  await until(1);
  writeFileSync(join(b, `.req-${ID}.tmp`), "x");
  renameSync(join(b, `.req-${ID}.tmp`), join(b, `req-${ID}`));
  await until(2);
  const code = new Promise((res) => child.on("close", res));
  child.stdin.end();
  assert.deepEqual(lines, ["ready", `1 req-${ID}`]);
  assert.equal(await code, 0);
});

test("#1384 the watcher lives while a run is under way, in a lane with a run; a reap of its lane, or its lane's last run, ends it", () => {
  const main = { lane: "main", dead: false };
  assert.deepEqual(watcherPlan({ phase: "start", lane: "main" }, null, ["main"]), { drop: false, start: "main" });
  assert.deepEqual(watcherPlan({ phase: "start", lane: "foundation" }, main, ["main", "foundation"]), { drop: false, start: null });
  // The main lane's reap killed it while the foundation pass runs: one starts in the foundation lane.
  assert.deepEqual(watcherPlan({ phase: "reaped", covered: "main" }, main, ["foundation"]), { drop: true, start: "foundation" });
  // The foundation lane's reap leaves it, but the main lane has no run left: its stdin is closed (#1384 B1).
  assert.deepEqual(watcherPlan({ phase: "reaped", covered: "foundation" }, main, []), { drop: true, start: null });
  assert.deepEqual(watcherPlan({ phase: "reaped", covered: "foundation" }, main, ["main"]), { drop: false, start: null });
  // Ended on its own: before it was ready its directories cannot be heard; after, it starts again at once.
  assert.equal(watcherPlan({ phase: "ended", ready: false }, main, ["main"]).close, true);
  assert.deepEqual(watcherPlan({ phase: "ended", ready: true, failed: false, reaped: false }, main, ["main"]), { drop: false, start: "main" });
});

test("#1384 an answer line goes only into the helper's pipe: a regular file or a link in its place is left alone", { skip: spawnSync("sh", ["-c", "command -v mkfifo"]).status !== 0 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-say-"));
  writeFileSync(join(dir, "ans-file"), "kept\n");
  spawnSync("mkfifo", [join(dir, "fifo")]);
  symlinkSync(join(dir, "fifo"), join(dir, "ans-link"));
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  assert.equal((await sayRequestLine(dir, "ans-file", "done x", env)).gone, "not a pipe");
  assert.equal(readFileSync(join(dir, "ans-file"), "utf8"), "kept\n");
  assert.equal((await sayRequestLine(dir, "ans-link", "done x", env)).gone, "ELOOP");
});
