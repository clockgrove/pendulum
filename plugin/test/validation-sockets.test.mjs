import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sandboxOwnReads, srtSettings, writeBwrapSockets } from "../scripts/lib/local.mjs";

// #1211: Pendulum's validation, setup and install commands may bind a unix socket in the stage's temp directory, as a
// test suite does on a CI runner, and reach nothing more than before. Proven in srt itself, with local mode's settings.
const onPath = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;
const noSrt = process.platform !== "linux" || !onPath("srt") || !onPath("bwrap");

// The stage's directories, then (`settle`) its srt settings, as stageEnv writes them when the stage starts.
function stage() {
  const root = mkdtempSync(join(tmpdir(), "s-"));
  const base = join(root, "stages");
  const tmp = join(base, "1211-own");
  for (const d of [tmp, join(base, "1212-other"), join(root, "host")]) mkdirSync(d, { recursive: true });
  const file = join(root, "srt.json");
  // The home is hidden (#1370): of it the command reads what the sandbox itself runs, this node included (under nvm or
  // mise it lives there), as a stage's own commands do (stageReads).
  const settle = () => writeFileSync(file, JSON.stringify(srtSettings({ domains: ["github.com"], writable: [tmp], readable: sandboxOwnReads(), sockets: [tmp], bwrapPath: writeBwrapSockets(join(root, "usage", "sockets")), hide: [base] })));
  // Asynchronous, so this process's own sockets answer while the command runs.
  const run = (script) =>
    new Promise((resolve) => {
      const c = spawn("srt", ["-s", file, "--", "env", `TMPDIR=${tmp}`, ...script]);
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  return { root, base, settle, run };
}

const listen = (path) =>
  new Promise((resolve) => {
    const s = createServer((c) => c.end("reached"));
    s.listen(path, () => resolve(s));
  });

// Prints each socket's outcome as JSON: "reached" or the error's code.
const reach = (paths) => `const net = require("node:net");
const one = (p) => new Promise((r) => { const c = net.connect(p); c.on("data", () => { r("reached"); c.destroy(); }); c.on("error", (e) => r(e.code)); });
(async () => { const out = []; for (const p of ${JSON.stringify(paths)}) out.push(await one(p)); console.log(JSON.stringify(out)); })();`;

test("#1211 in srt a validation command binds a unix socket under its TMPDIR and talks to it", { skip: noSrt }, async () => {
  const { settle, run } = stage();
  settle();
  const bind = `const net = require("node:net"); const p = require("node:path").join(process.env.TMPDIR, "bridge.sock");
const s = net.createServer((c) => c.end("ok")); s.on("error", (e) => { console.log(e.code); process.exit(1); });
s.listen(p, () => net.connect(p).on("data", (d) => { console.log(String(d)); s.close(); }));`;
  const r = await run([process.execPath, "-e", bind]);
  assert.equal(r.stdout.trim(), "ok", r.stderr);
});

test("#1211 in srt that command still reaches no host socket, other stage's socket, VM socket or off-list host", { skip: noSrt }, async () => {
  const { root, base, settle, run } = stage();
  // One bound before the stage started (a host service), one after, under another stage's directory.
  const host = await listen(join(root, "host", "h.sock"));
  settle();
  const other = await listen(join(base, "1212-other", "o.sock"));
  try {
    const sockets = await run([process.execPath, "-e", reach([join(root, "host", "h.sock"), join(base, "1212-other", "o.sock")])]);
    const got = JSON.parse(sockets.stdout || "null");
    assert.ok(got?.length === 2 && got.every((c) => c !== "reached"), sockets.stdout + sockets.stderr);
    // srt's proxy answers CONNECT to a host off the list with 403.
    if (onPath("curl")) {
      const off = await run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_connect}", "https://example.com"]);
      assert.equal(off.stdout, "403", off.stderr);
    }
    // AF_VSOCK (40), which on WSL2 reaches the Windows host: refused with EPERM before the address is looked at.
    if (onPath("python3")) {
      const vsock = await run(["python3", "-c", "import socket\ntry:\n  socket.socket(40, socket.SOCK_STREAM)\n  print(0)\nexcept OSError as e:\n  print(e.errno)"]);
      assert.equal(vsock.stdout.trim(), "1", vsock.stderr);
    }
  } finally {
    host.close();
    other.close();
  }
});

test("#1211 off Linux's filter: macOS allows sockets only in the stage's directory; Linux without the wrapper, none", () => {
  const mac = srtSettings({ home: "/h", credentials: [], writable: ["/t", "/c"], sockets: ["/t"], platform: "darwin" });
  assert.deepEqual([mac.network.allowUnixSockets, mac.network.allowAllUnixSockets, mac.bwrapPath], [["/t"], undefined, undefined]);
  const linux = srtSettings({ home: "/h", credentials: [], writable: ["/t"], sockets: ["/t"], bwrapPath: null, platform: "linux" });
  assert.deepEqual([linux.network.allowUnixSockets, linux.network.allowAllUnixSockets, linux.bwrapPath], [undefined, undefined, undefined]);
});
