// #1053: the proxy Claude Code's sandbox sends its commands' web traffic to when a stage relays a gateway key.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELAY_HOST, domainAllowed, openSandboxProxy } from "../scripts/lib/sandbox-proxy.mjs";
import { claudeLocalSettings } from "../scripts/lib/local.mjs";

test("#1053 domainAllowed: exact names and `*.` subdomains, case and a trailing dot ignored", () => {
  const list = ["example.com", "*.vercel.sh"];
  assert.deepEqual(
    ["example.com", "EXAMPLE.com.", "a.example.com", "ai-gateway.vercel.sh", "vercel.sh", "evil.com", "", RELAY_HOST].map((h) => domainAllowed(h, list)),
    [true, true, false, true, false, false, false, false],
  );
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

test("#1372 a proxy with no relay refuses the relay's name, and passes loopback only at a port named as a service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const service = net.createServer((s) => s.end());
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  const port = service.address().port;
  const proxy = await openSandboxProxy({ socketPath: join(dir, "proxy.sock"), relaySocket: null });
  try {
    proxy.allow(["example.com"]);
    const before = await exchange(proxy.socketPath, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`);
    proxy.services([port]);
    const named = await exchange(proxy.socketPath, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\n\r\n`);
    const byName = await exchange(proxy.socketPath, `CONNECT localhost:${port} HTTP/1.1\r\n\r\n`);
    const relay = await exchange(proxy.socketPath, `CONNECT ${RELAY_HOST}:80 HTTP/1.1\r\n\r\n`);
    assert.deepEqual([before, named, byName, relay].map(status), [403, 200, 403, 403]);
    assert.deepEqual(proxy.refused(), ["127.0.0.1", "localhost"], "the hosts refused as not allowed, for the Block's fix line");
  } finally {
    await proxy.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1440 close() ends a tunnel whose far end never closes and a CONNECT still in its lookup, so the stage that closes the proxy ends", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  // A far end that takes the client's close and never sends its own: a peer lost to a dropped network.
  const held = [];
  const service = net.createServer({ allowHalfOpen: true }, (s) => held.push(s.resume()));
  await new Promise((r) => service.listen(0, "127.0.0.1", r));
  // A CONNECT whose name never resolves: still in its lookup when the proxy closes.
  let asked = null;
  const lookedUp = new Promise((r) => (asked = r));
  const proxy = await openSandboxProxy({ socketPath: join(dir, "proxy.sock"), relaySocket: null, resolve: () => (asked(), new Promise(() => {})) });
  try {
    proxy.allow(["example.com"]);
    const pending = net.connect({ path: proxy.socketPath }, () => pending.write("CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
    const dropped = new Promise((r) => pending.on("close", r).on("error", () => {}));
    await lookedUp;
    proxy.services([service.address().port]);
    assert.equal(status(await new Promise((done) => {
      const c = net.connect({ path: proxy.socketPath }, () => c.write(`CONNECT 127.0.0.1:${service.address().port} HTTP/1.1\r\n\r\n`));
      c.once("data", (d) => (c.end(), done(String(d))));
      c.on("error", () => {});
    })), 200);
    await proxy.close();
    await dropped;
  } finally {
    for (const s of held) s.destroy();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
