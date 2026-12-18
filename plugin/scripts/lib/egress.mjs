// The network boundary for Pendulum's own commands on the agent's tree (the install, validation and its git work:
// backend.mjs sandbox.command and sandbox.git) on an Actions runner and in a cloud sandbox VM (#1372). Those commands run
// repository code, so they reach only the hosts the stage's sandboxes allow (backend.mjs hosts: `allowed_domains`, the
// built-in list and the Objective's host labels), as local mode's srt profile already holds them.
// - One proxy per stage (sandbox-proxy.mjs, with no relay behind it) decides by host name. Nothing passes it until a
//   confined command starts (confine), and it connects only to public addresses.
// - A systemd unit (an Actions runner) is kept to loopback by the kernel (proc.mjs CONFINED_PROPS) and reaches the proxy
//   on a loopback port this process bridges to it. Every service on 127.0.0.1 stays in reach. Whether the unit's IP
//   filter holds on this machine is probed once (ipFilterProbe): systemd starts a unit without one where the kernel or
//   the cgroup hierarchy cannot filter. A stage runs only where the probe saw it hold.
// - The namespace launcher (a cloud sandbox VM, no systemd) gives the command a network namespace of its own; a bridge
//   inside it reaches the proxy's Unix socket (proc.mjs EGRESS_BRIDGE), and by port the services the repository's
//   setup started on the machine's loopback.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import dgram from "node:dgram";
import net from "node:net";
import { join } from "node:path";
import { agentServicePorts, preparePendulumHome } from "./claude-runner.mjs";
import { SAFE_PATH, agentUser, asAgent, exec, whichSync } from "./proc.mjs";
import { openSandboxProxy } from "./sandbox-proxy.mjs";

/** Pendulum's directory for the proxy's socket on a runner: each stage's own directory under it, which the agent may only pass through. */
export const EGRESS_RUNNER_DIR = "/var/lib/pendulum-egress";
/** Where the proxy's port on a confined command's own loopback starts in the namespace launcher (proxyPort). */
export const NAMESPACE_PROXY_PORT = 3128;

const fail = (detail, fix) => ({ name: "egress boundary", status: "FAIL", detail, fix });

/** A listener on 127.0.0.1 (a port the system picks) that carries each connection to the Unix socket `socketPath`; resolves its port. */
function loopbackBridge(socketPath) {
  const server = net.createServer((sock) => {
    const up = net.connect({ path: socketPath });
    up.on("error", () => sock.destroy());
    sock.on("error", () => up.destroy());
    sock.pipe(up);
    up.pipe(sock);
  });
  server.unref();
  return new Promise((done, failed) => {
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => done(server.address().port));
  });
}

/** The proxy's socket handed to group `g` (the agent's), as root: the runner's user is not in that group. */
async function sudoChgrp(p, g) {
  const r = await exec("/usr/bin/sudo", ["-n", "/bin/chgrp", g, p], { env: { PATH: SAFE_PATH } });
  if (r.code !== 0) throw new Error(`its socket could not be handed to ${g}'s group: ${String(r.stderr).trim().split("\n").at(-1)?.slice(0, 160) || `exit ${r.code}`}`);
}

/**
 * The address the probe's listener takes: on this machine's loopback, so it always binds and nothing leaves the machine,
 * and outside what a confined unit is allowed (proc.mjs CONFINED_PROPS: 127.0.0.1 alone, not 127.0.0.0/8).
 */
export const PROBE_ADDRESS = "127.0.0.2";

/**
 * What the probe's two datagrams say (ipFilterProbe): `open` when the confined unit's arrived (no filter holds), `held`
 * when only the plain one's did, `unproven` when neither did (the probe itself does not work here, so it shows nothing).
 */
export const filterVerdict = ({ plain, confined }) => (confined ? "open" : plain ? "held" : "unproven");

/**
 * Whether a confined unit's IP filter holds on this machine: a UDP listener on PROBE_ADDRESS, sent one datagram from a
 * plain agent unit and one from a confined one. A filtered send fails in the sender at once (the kernel refuses it), so
 * no wait decides: after both units have ended this process sends the listener a last datagram of its own, and what was
 * read before it is what arrived (a socket's datagrams are read in the order they came). Returns filterVerdict's word.
 */
export async function ipFilterProbe({ run = exec, address = PROBE_ADDRESS } = {}) {
  const nonce = randomBytes(8).toString("hex");
  const seen = new Set();
  const sock = dgram.createSocket("udp4");
  let ended = () => {};
  sock.on("message", (m) => {
    seen.add(String(m).trim());
    if (seen.has(`end-${nonce}`)) ended();
  });
  const bound = await new Promise((done) => {
    sock.once("error", () => done(false));
    sock.bind(0, address, () => done(true));
  });
  if (!bound) return "unproven";
  try {
    const port = sock.address().port;
    const send = async (word, confined) => {
      const [cmd, args, env] = asAgent("/bin/bash", ["-c", 'echo "$1" > "/dev/udp/$2/$3"', "bash", `${word}-${nonce}`, address, String(port)], { PATH: SAFE_PATH }, [], null, { confined });
      await run(cmd, args, { env });
    };
    await send("plain", false);
    await send("confined", true);
    await new Promise((done, failed) => {
      ended = done;
      const last = dgram.createSocket("udp4");
      last.send(`end-${nonce}`, port, address, (e) => {
        last.close();
        if (e) failed(e);
      });
    });
    return filterVerdict({ plain: seen.has(`plain-${nonce}`), confined: seen.has(`confined-${nonce}`) });
  } catch {
    return "unproven";
  } finally {
    sock.close();
  }
}

/**
 * The proxy's port on a confined command's own loopback in the namespace launcher: the first from NAMESPACE_PROXY_PORT up
 * that is no service's (`services`, relayed on their own ports there). The namespace is new for each command and holds
 * no other listener, so no port needs asking for.
 */
export const proxyPort = (services = []) => {
  let port = NAMESPACE_PROXY_PORT;
  while (services.includes(port)) port += 1;
  return port;
};

/** The hosts Pendulum's proxy refused this stage's confined commands as not allowed (sandbox-proxy.mjs refused), or none. */
export const refusedHosts = () => agentUser()?.egress?.proxy.refused() ?? [];

/**
 * Open the stage's egress proxy for the agent `agent` (agent.mjs prepareAgent) and record it on the agent
 * (`agent.egress`, which proc.mjs asAgent reads for a confined command). Returns null, or doctor's FAIL row
 * (session.mjs doctorBlock) when the boundary cannot be made here: a confined command then has no way out at all.
 */
export async function openAgentEgress(agent, { runnerDir = EGRESS_RUNNER_DIR, which = whichSync, probe = ipFilterProbe, chgrp = sudoChgrp } = {}) {
  let dir = null;
  try {
    if (!existsSync(runnerDir)) await preparePendulumHome(runnerDir, "The egress proxy");
    dir = join(runnerDir, `stage-${randomBytes(6).toString("hex")}`);
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const made = dir;
    process.once("exit", () => rmSync(made, { recursive: true, force: true }));
    const proxy = await openSandboxProxy({ socketPath: join(dir, "proxy.sock"), relaySocket: null, group: agent.user, chgrp, background: true });
    if (agent.launcher === "namespace") {
      const socat = which("socat", { PATH: SAFE_PATH });
      const missing = [!socat && "socat", !which("ip", { PATH: SAFE_PATH }) && "ip (iproute2)"].filter(Boolean);
      if (missing.length) return fail(`${missing.join(" and ")} not on this machine: the install and validation run in a network namespace of their own, bridged to Pendulum's proxy`, "install socat and iproute2 on the machine");
      agent.egress = { proxy, port: NAMESPACE_PROXY_PORT, socket: proxy.socketPath, socat, services: [] };
      return null;
    }
    agent.egress = { proxy, port: await loopbackBridge(proxy.socketPath) };
  } catch (e) {
    if (dir) rmSync(dir, { recursive: true, force: true });
    return fail(`Pendulum's proxy for the install and validation could not start: ${String(e?.message || e).slice(0, 200)}`, "check that the runner's user has passwordless sudo and can write under /var/lib");
  }
  const verdict = await probe();
  if (verdict === "open") return fail("a systemd unit's IP filter (IPAddressDeny) does not hold on this runner: a confined unit reached an address beyond loopback", "run the stage on a runner whose systemd filters by address: the unified cgroup hierarchy (cgroup v2) and a kernel with cgroup BPF, as GitHub's hosted runners have");
  if (verdict === "unproven") return fail(`the probe of a systemd unit's IP filter (IPAddressDeny) does not work on this runner: a plain unit's datagram to ${PROBE_ADDRESS} did not arrive, so the filter was not seen to hold`, "check that the runner's loopback takes 127.0.0.0/8 and that its firewall lets a local UDP datagram through; Pendulum runs the install and validation only where it has seen the filter hold");
  return null;
}

/**
 * Before a confined command starts (backend.mjs): the proxy passes `hosts`, and in the namespace launcher the ports of
 * the services the repository's setup started (claude-runner.mjs agentServicePorts), as Claude Code's commands get
 * them. No agent or no proxy: nothing to do.
 */
export function confine(hosts, { services = agentServicePorts } = {}) {
  const agent = agentUser();
  const egress = agent?.egress;
  if (!egress) return;
  egress.proxy.allow(hosts);
  if (!egress.socat) return;
  egress.services = services(agent);
  egress.port = proxyPort(egress.services);
  egress.proxy.services(egress.services);
}
