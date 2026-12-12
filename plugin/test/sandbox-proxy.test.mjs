// #1053: the proxy Claude Code's sandbox sends its commands' web traffic to when a stage relays a gateway key.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { BRIDGE_FAILED, RELAY_HOST, bridged, domainAllowed, openSandboxProxy } from "../scripts/lib/sandbox-proxy.mjs";
import { RELAY_PING } from "../scripts/lib/gateway-relay.mjs";
import { privateAddress } from "../scripts/lib/network.mjs";
import { claudeLocalSettings } from "../scripts/lib/local.mjs";

test("#1053 domainAllowed: exact names and `*.` subdomains, case and a trailing dot ignored", () => {
  const list = ["example.com", "*.vercel.sh"];
  assert.deepEqual(
    ["example.com", "EXAMPLE.com.", "a.example.com", "ai-gateway.vercel.sh", "vercel.sh", "evil.com", "", RELAY_HOST].map((h) => domainAllowed(h, list)),
    [true, true, false, true, false, false, false, false],
  );
});

test("#1053 privateAddress: reserved ranges, and an IPv4 address an IPv6 one carries (mapped, NAT64, 6to4)", () => {
  const cases = { "8.8.8.8": false, "198.19.0.1": true, "224.0.0.1": true, "240.0.0.1": true, "192.0.0.8": true, "2606:4700::1111": false, "::ffff:127.0.0.1": true, "::ffff:8.8.8.8": false, "64:ff9b::a00:1": true, "64:ff9b::8.8.8.8": false, "2002:7f00:1::": true, "2002:808:808::1": false, "ff02::1": true };
  assert.deepEqual(Object.fromEntries(Object.keys(cases).map((a) => [a, privateAddress(a)])), cases);
});

test("#1053 Claude Code's settings name the proxy's port only when the stage relays a key", () => {
  assert.equal(claudeLocalSettings({ domains: ["example.com"], secrets: [] }).sandbox.network.httpProxyPort, undefined);
  assert.equal(claudeLocalSettings({ domains: ["example.com"], secrets: [], proxyPort: 41234 }).sandbox.network.httpProxyPort, 41234);
});

/** A raw exchange with the proxy's socket: what it answers to `request`, as text. */
const exchange = (socketPath, request) =>
  new Promise((done) => {
    const c = net.connect({ path: socketPath }, () => c.write(request));
    let got = "";
    c.on("data", (d) => {
      got += d;
      // A tunnel stays open: the status line is the answer.
      if (/^HTTP\/1\.1 200 Connection Established/.test(got)) c.end();
    });
    c.on("close", () => done(got));
    c.on("error", () => done(got));
  });
const status = (text) => Number(String(text).split(" ")[1]);

test("#1053 the proxy: the relay by its name, plain or tunnelled on port 80; nothing else unless allowed and public", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const seen = [];
  const relay = http.createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.host]);
    res.end("relay");
  });
  await new Promise((r) => relay.listen(join(dir, "relay.sock"), r));
  let requests = 0;
  // Every allowed name resolves to this machine here: the proxy must refuse it all the same.
  const proxy = await openSandboxProxy({ socketPath: join(dir, "proxy.sock"), relaySocket: join(dir, "relay.sock"), onRequest: () => (requests += 1), resolve: async () => [{ address: "127.0.0.1", family: 4 }] });
  try {
    const plain = await exchange(proxy.socketPath, `POST http://${RELAY_HOST}/v1/chat?x=1 HTTP/1.1\r\nhost: ${RELAY_HOST}\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}`);
    const tunnel = await exchange(proxy.socketPath, `CONNECT ${RELAY_HOST}:80 HTTP/1.1\r\nhost: ${RELAY_HOST}:80\r\n\r\n`);
    const before = await exchange(proxy.socketPath, "CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    proxy.allow(["example.com"]);
    const local = await exchange(proxy.socketPath, "CONNECT example.com:443 HTTP/1.1\r\n\r\n");
    const other = await exchange(proxy.socketPath, "CONNECT github.com:443 HTTP/1.1\r\n\r\n");
    const tls = await exchange(proxy.socketPath, `CONNECT ${RELAY_HOST}:443 HTTP/1.1\r\n\r\n`);
    const otherPlain = await exchange(proxy.socketPath, "GET http://github.com/ HTTP/1.1\r\nhost: github.com\r\nconnection: close\r\n\r\n");
    const origin = await exchange(proxy.socketPath, "GET / HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
    assert.deepEqual([plain, tunnel, before, local, other, tls, otherPlain, origin].map(status), [200, 200, 403, 403, 403, 403, 403, 400]);
    assert.deepEqual(seen, [["POST", "/v1/chat?x=1", RELAY_HOST]], "the relay got the plain request as sent");
    assert.equal(requests, 8, "every request counts toward the relay's reach");
  } finally {
    await proxy.close();
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A relay on `dir`/relay.sock that answers its ping with `id`, the proxy beside it, and their teardown. */
async function stack(dir, id) {
  const relay = http.createServer((req, res) => res.end(req.url === RELAY_PING ? `pendulum-relay ${id}\n` : "relay"));
  await new Promise((r) => relay.listen(join(dir, "relay.sock"), r));
  let counted = 0;
  const proxy = await openSandboxProxy({ socketPath: join(dir, "proxy.sock"), relaySocket: join(dir, "relay.sock"), onRequest: () => (counted += 1) });
  return { proxy, counted: () => counted, close: async () => (await proxy.close(), relay.close()) };
}
// Its exit, not its pipes' close: socat lives on in the group (a stage's own teardown kills the group), killed here.
const runBridged = (wrap) =>
  new Promise((done) => {
    const p = spawn(wrap[0], wrap[1], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.on("exit", (code) => {
      try {
        process.kill(-p.pid);
      } catch {}
      done({ code, stdout });
    });
  });
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

test("#1053 close() ends with a tunnel still open", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const s = await stack(dir, "x");
  const c = net.connect({ path: s.proxy.socketPath }, () => c.write(`CONNECT ${RELAY_HOST}:80 HTTP/1.1\r\n\r\n`));
  c.on("error", () => {});
  await new Promise((r) => c.once("data", r));
  await s.close();
  assert.equal(c.destroyed || c.readableEnded || (await new Promise((r) => c.once("close", () => r(true)))), true);
  rmSync(dir, { recursive: true, force: true });
});

test("#1053 the bridge runs the command only when its port answers as this stage's relay, its own check not counted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const s = await stack(dir, "ours");
  const port = await freePort();
  try {
    const ok = await runBridged(bridged({ socat: "socat", port, socket: s.proxy.socketPath, probe: "ours" }, "/bin/echo", ["ran"]));
    // Another listener on the port: socat cannot bind it, and what answers is not this relay.
    const other = net.createServer((c) => c.end("HTTP/1.0 200 OK\r\n\r\npendulum-relay theirs\n"));
    await new Promise((r) => other.listen(port, "127.0.0.1", r));
    const taken = await runBridged(bridged({ socat: "socat", port, socket: s.proxy.socketPath, probe: "ours" }, "/bin/echo", ["ran"]));
    other.close();
    const noSocat = await runBridged(bridged({ socat: "/nonexistent/socat", port, socket: s.proxy.socketPath, probe: "ours" }, "/bin/echo", ["ran"]));
    assert.deepEqual([ok, taken, noSocat].map((r) => [r.code, r.stdout.trim()]), [[0, "ran"], [BRIDGE_FAILED, ""], [BRIDGE_FAILED, ""]]);
    assert.equal(s.counted(), 0);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
