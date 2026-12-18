import "./temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PROBE_ADDRESS, confine, ipFilterProbe, openAgentEgress, proxyPort, refusedHosts } from "../scripts/lib/egress.mjs";
import { setAgent } from "../scripts/lib/proc.mjs";

/**
 * A unit's launch stood in for: the command after systemd-run's `--`, run here. `filter`: a confined unit's datagram to
 * the probe's address goes nowhere, as under a filter (to an address nothing listens on). `launch(confined)`: whether the unit starts.
 */
const units = ({ filter, launch = () => true }) => (cmd, args) =>
  new Promise((done) => {
    const confined = args.includes("--property=IPAddressDeny=any");
    if (!launch(confined)) return done({ code: 1 });
    const inner = args.slice(args.indexOf("--") + 1).map((a) => (a === PROBE_ADDRESS && confined && filter ? "127.0.0.3" : a.replaceAll("$$", "$")));
    execFile(inner[0], inner.slice(1), (e) => done({ code: e ? 1 : 0 }));
  });

test("#1372 the units' IP filter, read from the datagrams that arrive: held only when the confined unit ran, its control arrived and its datagram outside loopback did not", async () => {
  setAgent({ user: "pendulum-agent", home: "/a", tmp: "/a/tmp", allow: new Set() });
  try {
    assert.equal(await ipFilterProbe({ run: units({ filter: true }) }), "held");
    assert.equal(await ipFilterProbe({ run: units({ filter: false }) }), "open");
    assert.equal(await ipFilterProbe({ run: units({ filter: true, launch: (confined) => !confined }) }), "unproven", "a confined unit that never ran shows nothing");
    assert.equal(await ipFilterProbe({ run: units({ filter: true, launch: () => false }) }), "unproven");
  } finally {
    setAgent(null);
  }
});

test("#1372 the stage's egress proxy: a runner whose filter is open or unproven Blocks; else the agent's confined commands get its port", async () => {
  const opts = { runnerDir: mkdtempSync(join(tmpdir(), "egress-")), chgrp: async () => {} };
  for (const verdict of ["open", "unproven"]) {
    const row = await openAgentEgress({ user: "pendulum-agent", launcher: "systemd" }, { ...opts, probe: async () => verdict });
    assert.deepEqual([row.status, row.name], ["FAIL", "egress boundary"], verdict);
  }
  const agent = { user: "pendulum-agent", launcher: "systemd" };
  assert.equal(await openAgentEgress(agent, { ...opts, probe: async () => "held" }), null);
  assert.ok(agent.egress.port > 0 && !agent.egress.socat, "a loopback port of this process's, no bridge in the unit");
  // A cloud sandbox VM: the bridge's socat and the socket, setup's services offered by port, the proxy's port beside them.
  const vm = { user: "pendulum-agent", launcher: "namespace", uid: 1500 };
  assert.equal(await openAgentEgress(vm, { ...opts, which: (n) => `/usr/bin/${n}` }), null);
  setAgent(vm);
  try {
    confine(["example.com"], { services: () => [5432, proxyPort()] });
    assert.deepEqual([vm.egress.socat, vm.egress.services, vm.egress.port], ["/usr/bin/socat", [5432, proxyPort()], proxyPort() + 1]);
    assert.deepEqual(refusedHosts(), [], "nothing refused yet");
  } finally {
    setAgent(null);
    await Promise.all([agent, vm].map((a) => a.egress.proxy.close()));
  }
  const bare = await openAgentEgress({ user: "pendulum-agent", launcher: "namespace" }, { ...opts, which: () => null });
  assert.equal(bare.status, "FAIL", "no socat or ip: no bridge, so no stage");
});
