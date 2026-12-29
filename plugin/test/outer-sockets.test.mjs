import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bwrapSocketsScript, codexDaemonViews, ensureHarnessHomes, harnessOuterSettings, writeOuterBwrap } from "../scripts/lib/local.mjs";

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

const MOUNTS = ["85 69 8:48 / / rw - ext4 /dev/sdd rw", "86 85 0:40 / /mnt/wslg rw - tmpfs none rw", "87 86 8:48 / /mnt/wslg/distro ro - ext4 /dev/sdd rw", "135 85 0:70 / /mnt/c rw - 9p C: rw"];

test("codexDaemonViews: Codex's daemon folder as a hidden second mount of its disk shows it, and nowhere else", () => {
  const views = (...more) => codexDaemonViews({ mounts: [...MOUNTS, ...more].join("\n"), uid: 7 });
  assert.deepEqual(views(), [["/mnt/wslg", "/mnt/wslg/distro/tmp/codex-daemon-7"]]);
  assert.deepEqual(views("90 85 0:99 / /tmp rw - tmpfs tmpfs rw"), [], "/tmp on a file system of its own");
  assert.deepEqual(views("90 85 8:48 /home /srv/homes rw - ext4 /dev/sdd rw", "91 85 8:48 / /srv/disk rw - ext4 /dev/sdd rw"), views(), "a mount without the folder, and one nothing hides");
  assert.deepEqual(views("92 85 8:48 / /run/host rw - ext4 /dev/sdd rw"), views(), "/run is not hidden whole");
  assert.deepEqual(codexDaemonViews({ mounts: null }), []);
});

test("the outer sandbox's bubblewrap keeps that folder's place under the hidden directory, and nothing else of the disk", { skip: noSrt }, () => {
  const root = mkdtempSync(join(tmpdir(), "o-"));
  const [hidden, seen] = [join(root, "wslg"), join(root, "wslg", "distro", "tmp", "codex-daemon-7")];
  mkdirSync(join(hidden, "distro", "home"), { recursive: true });
  const script = join(root, "bwrap");
  writeFileSync(script, bwrapSocketsScript("/usr/bin/env", null, null, [], [[hidden, seen]]).replace('"/usr/bin/env"', "bwrap"), { mode: 0o755 });
  const r = spawnSync(script, ["--bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--ro-bind", mkdtempSync(join(root, "empty-")), hidden, "--", "sh", "-c", 'find "$1"; touch "$1/x" 2>/dev/null || echo read-only', "sh", hidden], { encoding: "utf8" });
  assert.deepEqual(r.stdout.trim().split("\n"), [hidden, join(hidden, "distro"), join(hidden, "distro", "tmp"), seen, "read-only"], r.stderr);
  assert.ok(!existsSync(seen), "nothing is made outside the sandbox");
});
