import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeLocalSettings, harnessOuterSettings, srtSettings, windowsDrives } from "../scripts/lib/local.mjs";

// #1534: no sandbox reads a Windows drive mount (found by type, never by letter), and Claude Code's sandbox reads none of
// what the developer keeps in the folder a stage runs on.
const MOUNTS = [
  "/dev/sdc / ext4 rw,relatime 0 0",
  "drivers /usr/lib/wsl/drivers 9p ro,nosuid,nodev,noatime,aname=drivers;fmask=222;dmask=222,cache=0x5,access=client,msize=65536,trans=fd,rfd=8,wfd=8 0 0",
  "C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,cache=0x5,access=client,msize=65536,trans=fd,rfd=6,wfd=6 0 0",
  "Q: /mnt/my\\040drive drvfs rw,noatime,uid=1000,gid=1000,case=off 0 0",
].join("\n");

test("#1534 the sandboxes deny Windows drive mounts, and Claude Code's the stage's own config folders", () => {
  const drives = windowsDrives(MOUNTS);
  assert.deepEqual(drives, ["/mnt/c", "/mnt/my drive"]);
  const clone = "/mnt/c/src/repo";
  const cmd = srtSettings({ writable: [clone], clone, home: "/h", env: {}, credentials: [], platform: "linux", drives }).filesystem;
  assert.deepEqual(cmd.denyRead.filter((p) => p.startsWith("/mnt")), drives);
  // What the stage is given on a drive is still bound back.
  assert.ok(cmd.allowRead.includes(clone));
  const outer = harnessOuterSettings({ harness: "claude", writable: [clone], clone, home: "/h", env: { CLAUDE_CONFIG_DIR: "/h/.claude-x" }, credentials: [], drives }).filesystem;
  assert.deepEqual(outer.denyRead.filter((p) => p.startsWith("/mnt/c") || p.startsWith("/mnt/my")), drives);
  const own = ["plugins", "skills", "agents", "commands", "rules", "session-env", "shell-snapshots", "CLAUDE.md"].map((n) => `/h/.claude-x/${n}`);
  const claude = claudeLocalSettings({ home: "/h", env: { CLAUDE_CONFIG_DIR: "/h/.claude-x" }, credentials: ["/h/.ssh"] });
  assert.deepEqual(claude.sandbox.filesystem.denyRead, ["/h/.ssh", ...own, "/proc"]);
  for (const p of own) assert.ok(claude.permissions.deny.includes(`Read(/${p})`) && claude.permissions.deny.includes(`Read(/${p}/**)`), p);
});
