// The HTTP proxy Claude Code's sandbox sends its commands' web traffic to when a stage relays a gateway key (#1053).
// From Claude Code 2.1.346 its Linux sandbox starts the system's bubblewrap whatever comes first on PATH, so the relay's
// bwrap shim (relay-shim.mjs) no longer puts a forwarder in each command's namespace. Claude Code's own setting
// `sandbox.network.httpProxyPort` names a proxy of the caller's: every sandboxed command's HTTP and HTTPS request goes to
// it, and Claude Code then filters none of them by `allowedDomains` (its SOCKS proxy still does). This is that proxy.
// - It listens on a Unix socket beside the relay's. The harness's launch starts a bridge (PROXY_BRIDGE) on 127.0.0.1:<port>
//   in the harness's own network namespace (local mode's outer srt sandbox, or the runner's), the port the settings name.
// - It is the network policy for those requests: a CONNECT or an absolute-URL request reaches a host only when the host is
//   one of the stage's allowed domains (exact, or `*.example.com` for its subdomains), and only at an address no probe
//   connects to (network.mjs privateAddress refuses loopback, private and link-local ones), so an allowed name that
//   resolves to this machine reaches nothing of it.
// - One more host, RELAY_HOST (a `.invalid` name, which never resolves): a plain-HTTP request to it goes to the relay's
//   socket, path, method, headers and body as sent, and a CONNECT to its port 80 is a tunnel to that socket (Node's
//   fetch sends plain HTTP that way). The relay still wants the stage's token on every call.
// - No upgrade, no CONNECT to the relay's other ports, no origin-form request: refused.
import { lookup } from "node:dns/promises";
import { chmodSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { allowedBy } from "./logic.mjs";
import { privateAddress } from "./network.mjs";
import { RELAY_PING } from "./gateway-relay.mjs";

/** The relay's name for commands that reach it through this proxy; `.invalid` never resolves (RFC 2606). */
export const RELAY_HOST = "gateway.pendulum.invalid";
/** PENDULUM_GATEWAY_URL for a command behind this proxy. */
export const RELAY_PROXY_URL = `http://${RELAY_HOST}`;

/** `host` with no trailing dot, in lower case, and its IPv6 brackets off. */
const bare = (host) => String(host || "").toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");

/**
 * Whether `host` is one of `domains`: an entry names one host exactly, or `*.example.com` names every host under
 * example.com (not example.com itself).
 */
export const domainAllowed = (host, domains) => !!bare(host) && allowedBy(bare(host), domains.map(bare));

/** The first address `host` resolves to that is not private, or null (none, or the lookup failed). */
async function publicAddress(host, resolve) {
  const h = bare(host);
  if (net.isIP(h)) return privateAddress(h) ? null : h;
  try {
    const all = await resolve(h, { all: true });
    return all.find((a) => !privateAddress(a.address))?.address ?? null;
  } catch {
    return null;
  }
}

const HOP = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"]);
/** A request's headers without the hop-by-hop ones and the proxy's own. */
const forwardHeaders = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k.toLowerCase())));

/** How long an upstream connection to an allowed host may sit idle before the proxy drops it. */
const IDLE_MS = 10 * 60 * 1000;

const refuse = (res, status, why) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "text/plain", connection: "close" });
  res.end(`pendulum sandbox proxy: ${why}\n`);
};

/**
 * Open the proxy on `socketPath` (mode 600; `group`, with `chgrp`, hands it to the agent's group as 660). `relaySocket`:
 * the relay's Unix socket. `onRequest`: called for every request the proxy takes (the relay's ping count: harness.mjs
 * flags a pass whose commands ran and reached neither). Returns {socketPath, allow(domains), close()}; nothing passes
 * until allow() names the stage's domains.
 */
export async function openSandboxProxy({ socketPath, relaySocket, onRequest = () => {}, group = null, chgrp = null, resolve = lookup }) {
  let domains = [];
  // Every tunnel's two sockets: close() destroys them, since server.close() waits on a CONNECT socket it does not end.
  const tunnels = new Set();
  const tunnel = (sock, up, head) => {
    tunnels.add(sock).add(up);
    const drop = () => {
      sock.destroy();
      up.destroy();
      tunnels.delete(sock);
      tunnels.delete(up);
    };
    sock.on("error", drop).on("close", drop);
    up.on("error", drop).on("close", drop);
    return () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    };
  };
  // A plain request's upstream call: answered into `res`, and dropped when the client goes before the answer is through
  // (a command's timeout killing curl ends the gateway call it made, as the old forwarder passed the close on).
  const relay = (res, up, req, why) => {
    up.on("response", (r) => {
      res.writeHead(r.statusCode, r.statusMessage, forwardHeaders(r.headers));
      r.pipe(res);
    });
    up.on("error", () => refuse(res, 502, why));
    req.socket.on("close", () => !res.writableFinished && up.destroy());
    req.pipe(up);
  };
  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url);
    } catch {
      url = null;
    }
    const host = url && bare(url.hostname);
    // The bridge's own check at launch (PROXY_BRIDGE) is no command's request: not counted.
    if (!(host === RELAY_HOST && req.method === "GET" && url.pathname === RELAY_PING && !url.search)) onRequest();
    if (!url) return refuse(res, 400, "only absolute-URL requests are proxied");
    if (url.protocol !== "http:") return refuse(res, 400, `${url.protocol} is not proxied as a plain request`);
    if (host === RELAY_HOST) return relay(res, http.request({ socketPath: relaySocket, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...forwardHeaders(req.headers), host: RELAY_HOST } }), req, "the gateway relay did not answer");
    if (!domainAllowed(host, domains)) return refuse(res, 403, `${host} is not an allowed domain`);
    publicAddress(host, resolve).then((address) => {
      if (!address) return refuse(res, 403, `${host} resolves to no public address`);
      if (res.destroyed) return;
      const up = http.request({ host: address, port: Number(url.port) || 80, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...forwardHeaders(req.headers), host: url.host }, timeout: IDLE_MS });
      up.on("timeout", () => up.destroy(new Error("idle")));
      relay(res, up, req, `${host} did not answer`);
    });
  });
  server.on("connect", (req, sock, head) => {
    onRequest();
    const no = (status, why) => sock.end(`HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Request"}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\npendulum sandbox proxy: ${why}\n`);
    // The authority, read as a URL's host and port (http's default port, 80, reads as empty).
    let target;
    try {
      target = new URL(`http://${req.url}`);
    } catch {
      return no(400, "CONNECT wants host:port");
    }
    if (target.username || target.password || target.pathname !== "/" || target.search || target.hash) return no(400, "CONNECT wants host:port");
    const port = Number(target.port) || 80;
    const host = bare(target.hostname);
    // The relay through a tunnel: Node's own proxy support (NODE_USE_ENV_PROXY) sends a plain-HTTP request as a CONNECT to
    // port 80. The tunnel carries the plain HTTP the relay reads; any other port is a TLS client the relay cannot answer.
    if (host === RELAY_HOST) {
      if (port !== 80) return no(403, `the relay is plain HTTP on port 80: ${RELAY_PROXY_URL}`);
      const up = net.connect({ path: relaySocket });
      up.once("connect", tunnel(sock, up, head));
      return;
    }
    if (!domainAllowed(host, domains)) return no(403, `${host} is not an allowed domain`);
    publicAddress(host, resolve).then((address) => {
      if (!address) return no(403, `${host} resolves to no public address`);
      if (sock.destroyed) return;
      const up = net.connect(port, address);
      up.setTimeout(IDLE_MS, () => up.destroy());
      up.once("connect", tunnel(sock, up, head));
    });
  });
  // No upgrade passes: a WebSocket to the relay or elsewhere would be a channel the proxy cannot read.
  server.on("upgrade", (req, sock) => sock.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n"));
  rmSync(socketPath, { force: true });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, done);
  });
  chmodSync(socketPath, 0o600);
  if (group && chgrp) {
    await chgrp(socketPath, group);
    chmodSync(socketPath, 0o660);
  }
  return {
    socketPath,
    allow(list) {
      domains = [...new Set((list || []).map(bare).filter(Boolean))];
    },
    // Resolves once the socket stops listening and every connection is dropped, a tunnel's included: never waits on a
    // client or an upstream.
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
        for (const s of tunnels) s.destroy();
        tunnels.clear();
        rmSync(socketPath, { force: true });
      }),
  };
}

/** The exit code PROXY_BRIDGE ends with when its bridge did not come up: harness.mjs Blocks on it, naming the bridge. */
export const BRIDGE_FAILED = 86;

/**
 * The launch wrapper for a harness behind this proxy: `bash -p -c PROXY_BRIDGE bash <socat> <port> <socket> <probe>
 * <command...>` starts socat on the harness namespace's 127.0.0.1:<port> to the proxy's socket (the port Claude Code's
 * httpProxyPort names), then asks this stage's relay through it for its ping (RELAY_PING), again every 20 ms for up to
 * about 2 s, and runs the command only when socat is still running and an answer carries this relay's `probe` id: a port another listener holds (another stage's
 * bridge) never takes this stage's traffic. Else it exits BRIDGE_FAILED, socat's own error on stderr. Its arguments are
 * values, never script text.
 */
export const PROXY_BRIDGE = [
  'x="$1"; p="$2"; s="$3"; id="$4"; shift 4',
  '"$x" "TCP4-LISTEN:$p,bind=127.0.0.1,fork,reuseaddr" "UNIX-CONNECT:$s" </dev/null >/dev/null &',
  "b=$!; ok=",
  "for ((i = 0; i < 100; i++)); do",
  '  kill -0 "$b" 2>/dev/null || break',
  `  if { exec 9<>"/dev/tcp/127.0.0.1/$p"; } 2>/dev/null; then printf 'GET ${RELAY_PROXY_URL}${RELAY_PING} HTTP/1.0\\r\\n\\r\\n' >&9; r="$(timeout 5 cat <&9)"; exec 9<&-; [[ "$r" == *"pendulum-relay $id"* ]] && { ok=1; break; }; fi`,
  "  /bin/sleep 0.02",
  "done",
  `[[ -n "$ok" ]] && kill -0 "$b" 2>/dev/null || { echo "pendulum: the sandbox proxy's bridge on 127.0.0.1:$p did not come up" >&2; kill "$b" 2>/dev/null; exit ${BRIDGE_FAILED}; }`,
  'exec "$@"',
].join("\n");

/** The wrapped launch: [cmd, args] that run `cmd args` behind the bridge, checked against the relay's `probe` id. */
export const bridged = ({ socat, port, socket, probe }, cmd, args) => ["/bin/bash", ["-p", "-c", PROXY_BRIDGE, "bash", socat, String(port), socket, probe, cmd, ...args]];
