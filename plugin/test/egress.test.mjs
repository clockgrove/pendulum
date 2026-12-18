import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { confine, filterVerdict, openAgentEgress } from "../scripts/lib/egress.mjs";
import { setAgent } from "../scripts/lib/proc.mjs";

test("#1372 the units' IP filter: a confined unit that connects is an open runner, whatever the plain one did", () => {
  assert.equal(filterVerdict({ plain: true, confined: false }), "held");
  assert.equal(filterVerdict({ plain: true, confined: true }), "open");
  assert.equal(filterVerdict({ plain: false, confined: false }), "unproven", "the address answers no one: the dial tells nothing");
});

test("#1372 the stage's egress proxy: a runner whose filter does not hold Blocks; else the agent's confined commands get its port", async () => {
  const opts = { runnerDir: mkdtempSync(join(tmpdir(), "egress-")), chgrp: async () => {} };
  const open = await openAgentEgress({ user: "pendulum-agent", launcher: "systemd" }, { ...opts, probe: async () => "open" });
  assert.deepEqual([open.status, open.name], ["FAIL", "egress boundary"]);
  const agent = { user: "pendulum-agent", launcher: "systemd" };
  assert.equal(await openAgentEgress(agent, { ...opts, probe: async () => "held" }), null);
  assert.ok(agent.egress.port > 0 && !agent.egress.socat, "a loopback port of this process's, no bridge in the unit");
  // A cloud sandbox VM: the bridge's socat and the socket, and setup's services offered by port.
  const vm = { user: "pendulum-agent", launcher: "namespace", uid: 1500 };
  assert.equal(await openAgentEgress(vm, { ...opts, which: (n) => `/usr/bin/${n}` }), null);
  setAgent(vm);
  try {
    confine(["example.com"], { services: () => [5432, vm.egress.port] });
    assert.deepEqual([vm.egress.socat, vm.egress.services], ["/usr/bin/socat", [5432]]);
  } finally {
    setAgent(null);
    await Promise.all([agent, vm].map((a) => a.egress.proxy.close()));
  }
  const bare = await openAgentEgress({ user: "pendulum-agent", launcher: "namespace" }, { ...opts, which: () => null });
  assert.equal(bare.status, "FAIL", "no socat or ip: no bridge, so no stage");
});
