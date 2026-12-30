import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexDaemonDir, ensureHarnessHomes, harnessOuterSettings, writeOuterBwrap } from "../scripts/lib/local.mjs";

// #1215: local mode's outer harness sandbox allows every unix socket (its harness's own sandbox needs them), which turns
// srt's socket filter off. Pendulum's bubblewrap refuses AF_VSOCK and io_uring there in its stead, and the sockets the
// harness uses still work. Proven in srt itself, with the profile stageEnv writes.
const onPath = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
const noSrt = process.platform !== "linux" || !onPath("srt") || !onPath("bwrap") || !onPath("python3");

// errno of socket(AF_VSOCK), of io_uring_setup (425 on x64 and arm64), then each unix socket's outcome ("ok" or errno).
const PROBE = `import ctypes, os, socket, sys
def vsock():
  try:
    socket.socket(40, socket.SOCK_STREAM).close(); return 0
  except OSError as e:
    return e.errno
libc = ctypes.CDLL(None, use_errno=True)
uring = 0 if libc.syscall(425, 1, ctypes.create_string_buffer(120)) >= 0 else ctypes.get_errno()
def unix(bind, path):
  try:
    if bind:
      s = socket.socket(socket.AF_UNIX); s.bind(path); s.listen(1)
      c = socket.socket(socket.AF_UNIX); c.connect(path); a, _ = s.accept(); a.sendall(b"ok")
    else:
      c = socket.socket(socket.AF_UNIX); c.connect(path)
    return c.recv(2).decode()
  except OSError as e:
    return e.errno
print(vsock(), uring, unix(True, os.path.join(os.environ["TMPDIR"], "own.sock")), unix(False, sys.argv[1]))`;

test("#1215 in srt the outer harness sandbox refuses AF_VSOCK and io_uring, and the harness's unix sockets still work", { skip: noSrt }, async () => {
  const root = mkdtempSync(join(tmpdir(), "o-"));
  const [clone, tmp, relay, home] = ["c", "t", "r", "h"].map((d) => join(root, d));
  for (const d of [clone, tmp, relay, home]) mkdirSync(d, { recursive: true });
  ensureHarnessHomes("claude", {}, home);
  // The gateway relay's socket, which the outer sandbox keeps reachable (harnessOuterSettings relaySocketDir).
  const server = await new Promise((resolve) => {
    const s = createServer((c) => c.end("ok"));
    s.listen(join(relay, "r.sock"), () => resolve(s));
  });
  const file = join(root, "outer.json");
  writeFileSync(file, JSON.stringify(harnessOuterSettings({ harness: "claude", domains: ["github.com"], writable: [clone, tmp], clone, home, env: {}, credentials: [], relaySocketDir: relay, bwrapPath: writeOuterBwrap("claude", join(root, "usage", "outer")) })));
  try {
    const r = await new Promise((resolve) => {
      const c = spawn("srt", ["-s", file, "--", "env", `TMPDIR=${tmp}`, "python3", "-c", PROBE, join(relay, "r.sock")]);
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      c.on("close", () => resolve({ out, err }));
    });
    // EPERM (1) for both; the harness's own socket under its TMPDIR, and the relay's.
    assert.deepEqual(r.out.trim().split(" "), ["1", "1", "ok", "ok"], r.err);
  } finally {
    server.close();
  }
});

// #1951: Codex runs no command where its daemon's folder has a mount inside, is open to others, or is missing.
test("beside a running Codex daemon, a Codex stage gets an empty folder of its own and the other harnesses' hide the socket", { skip: process.platform !== "linux" }, async (t) => {
  // Under a user id of the test's own, so the folder is no real daemon's.
  const uid = 2_000_000_000 + process.pid;
  t.mock.method(process, "getuid", () => uid);
  const dir = codexDaemonDir();
  mkdirSync(dir, { mode: 0o700 });
  const sock = join(dir, "live");
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    const root = mkdtempSync(join(tmpdir(), "o-"));
    const [clone, home] = [join(root, "c"), join(root, "h")];
    for (const d of [clone, home]) mkdirSync(d);
    const settings = (harness) => {
      ensureHarnessHomes(harness, {}, home);
      return harnessOuterSettings({ harness, domains: [], writable: [clone], clone, home, env: {}, credentials: [], bwrapPath: writeOuterBwrap(harness, join(root, harness)) });
    };
    assert.deepEqual(["claude", "copilot", "codex"].map((h) => settings(h).filesystem.denyRead.includes(sock)), [true, true, false]);
    if (noSrt) return;
    const file = join(root, "outer.json");
    writeFileSync(file, JSON.stringify(settings("codex")));
    const probe = `import json, os, stat, sys
d = sys.argv[1]
print(json.dumps([[l.split()[4] for l in open("/proc/self/mountinfo") if l.split()[4].startswith(d)], os.listdir(d), stat.S_IMODE(os.stat(d).st_mode)]))`;
    const r = spawnSync("srt", ["-s", file, "--", "python3", "-c", probe, dir], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(r.stdout || "null"), [[dir], [], 0o700], r.stderr);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
