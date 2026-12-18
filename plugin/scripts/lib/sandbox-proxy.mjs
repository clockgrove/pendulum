// The HTTP proxy Claude Code's sandbox sends its commands' web traffic to when a stage relays a gateway key (#1053).
// Claude Code's Linux sandbox (2.1.346 and later) starts the system's bubblewrap whatever comes first on PATH, so the
// relay's bwrap shim (relay-shim.mjs) puts no forwarder in each command's namespace. Claude Code's own setting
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
// The same proxy, with no relay behind it, is the only way out for Pendulum's own commands on the agent's tree on a
// runner and in a cloud sandbox VM (egress.mjs, #1372). There a CONNECT to `127.0.0.1:<port>` passes for the ports
// services() names, and no other: the machine's own services, for a command whose loopback is its own.
import { lookup } from "node:dns/promises";
import { chmodSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { DENIED_HOSTS_MAX, allowedBy } from "./logic.mjs";
import { privateAddress } from "./network.mjs";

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

const refuse = (res, status, why) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "content-type": "text/plain", connection: "close" });
  res.end(`pendulum sandbox proxy: ${why}\n`);
};

/**
 * Open the proxy on `socketPath` (mode 600; `group`, with `chgrp`, hands it to the agent's group as 660). `relaySocket`:
 * the relay's Unix socket, or null for a proxy with no relay (RELAY_HOST is then refused). `onRequest`: called for every
 * request the proxy takes (the relay's ping count: harness.mjs flags a pass whose commands ran and reached neither).
 * `background`: the listener does not keep the process alive. Returns {socketPath, allow(domains), services(ports),
 * refused(), close()}; nothing passes until allow() names the stage's domains. refused(): the hosts refused as not
 * allowed so far, the first DENIED_HOSTS_MAX of them (all a Blocked notice names: logic.mjs deniedHostsOf).
 */
export async function openSandboxProxy({ socketPath, relaySocket, onRequest = () => {}, group = null, chgrp = null, resolve = lookup, background = false }) {
  let domains = [];
  let local = new Set();
  const refusedHosts = new Set();
  const notAllowed = (host) => {
    if (refusedHosts.size < DENIED_HOSTS_MAX) refusedHosts.add(host);
    return `${host} is not an allowed domain`;
  };
  // What close() ends itself, each held until it has closed: a CONNECT's client socket from the request on (it is no
  // connection of the HTTP server's any more), a tunnel's far end, and a plain request's upstream. One whose far end
  // never answers its close (a network that dropped) would hold close() open forever, or the process after it.
  const open = new Set();
  let closed = false;
  const hold = (end) => {
    open.add(end);
    end.on("close", () => open.delete(end));
    return end;
  };
  const tunnel = (sock, up) => {
    hold(up);
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
  };
  // A plain request's upstream: gone with a client that closed before its answer was whole.
  const upstream = (res, up) => {
    res.on("close", () => res.writableFinished || up.destroy());
    return hold(up);
  };
  const server = http.createServer((req, res) => {
    onRequest();
    let url;
    try {
      url = new URL(req.url);
    } catch {
      return refuse(res, 400, "only absolute-URL requests are proxied");
    }
    if (url.protocol !== "http:") return refuse(res, 400, `${url.protocol} is not proxied as a plain request`);
    const host = bare(url.hostname);
    if (host === RELAY_HOST && !relaySocket) return refuse(res, 403, "no relay is behind this proxy");
    if (host === RELAY_HOST) {
      const up = http.request({ socketPath: relaySocket, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...forwardHeaders(req.headers), host: RELAY_HOST } }, (r) => {
        res.writeHead(r.statusCode, r.statusMessage, forwardHeaders(r.headers));
        r.pipe(res);
      });
      up.on("error", () => refuse(res, 502, "the gateway relay did not answer"));
      req.pipe(upstream(res, up));
      return;
    }
    if (!domainAllowed(host, domains)) return refuse(res, 403, notAllowed(host));
    publicAddress(host, resolve).then((address) => {
      if (closed || res.destroyed) return;
      if (!address) return refuse(res, 403, `${host} resolves to no public address`);
      const up = http.request({ host: address, port: Number(url.port) || 80, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...forwardHeaders(req.headers), host: url.host } }, (r) => {
        res.writeHead(r.statusCode, r.statusMessage, forwardHeaders(r.headers));
        r.pipe(res);
      });
      up.on("error", () => refuse(res, 502, `${host} did not answer`));
      req.pipe(upstream(res, up));
    });
  });
  server.on("connect", (req, sock, head) => {
    onRequest();
    hold(sock);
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
    if (host === RELAY_HOST && !relaySocket) return no(403, "no relay is behind this proxy");
    if (host === RELAY_HOST) {
      if (port !== 80) return no(403, `the relay is plain HTTP on port 80: ${RELAY_PROXY_URL}`);
      const up = net.connect({ path: relaySocket }, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      tunnel(sock, up);
      return;
    }
    // A service of this machine's (services()): its port on IPv4 loopback, by address, never by a name that resolves there.
    const service = host === "127.0.0.1" && local.has(port);
    if (!service && !domainAllowed(host, domains)) return no(403, notAllowed(host));
    (service ? Promise.resolve(host) : publicAddress(host, resolve)).then((address) => {
      if (closed) return sock.destroy();
      if (!address) return no(403, `${host} resolves to no public address`);
      const up = net.connect(port, address, () => {
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head?.length) up.write(head);
        up.pipe(sock);
        sock.pipe(up);
      });
      tunnel(sock, up);
    });
  });
  // No upgrade passes: a WebSocket to the relay or elsewhere would be a channel the proxy cannot read.
  server.on("upgrade", (req, sock) => sock.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n"));
  rmSync(socketPath, { force: true });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, done);
  });
  if (background) server.unref();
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
    refused: () => [...refusedHosts],
    services(ports) {
      local = new Set((ports || []).filter((p) => Number.isInteger(p) && p > 0 && p < 65536));
    },
    close: () =>
      new Promise((done) => {
        closed = true;
        server.close(() => done());
        server.closeAllConnections?.();
        for (const end of open) end.destroy();
        rmSync(socketPath, { force: true });
      }),
  };
}

/**
 * The launch wrapper for a harness behind this proxy: `bash -p -c PROXY_BRIDGE bash <socat> <port> <socket> <command...>`
 * starts socat on the harness namespace's 127.0.0.1:<port> to the proxy's socket (the port Claude Code's httpProxyPort
 * names), waits for it (up to 2 s), then runs the command. Its arguments are values, never script text.
 */
export const PROXY_BRIDGE = [
  'x="$1"; p="$2"; s="$3"; shift 3',
  '"$x" "TCP4-LISTEN:$p,bind=127.0.0.1,fork,reuseaddr" "UNIX-CONNECT:$s" </dev/null >/dev/null 2>&1 &',
  'for ((i = 0; i < 100; i++)); do if (exec 9<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then break; fi; /bin/sleep 0.02; done',
  'exec "$@"',
].join("\n");

/** The wrapped launch: [cmd, args] that run `cmd args` behind the bridge. */
export const bridged = ({ socat, port, socket }, cmd, args) => ["/bin/bash", ["-p", "-c", PROXY_BRIDGE, "bash", socat, String(port), socket, cmd, ...args]];
