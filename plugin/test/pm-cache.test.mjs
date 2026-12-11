// #1034: every local stage had its own Corepack home, so eight stages that started together each downloaded the same
// pnpm through the sandbox's proxy, and three Blocked when it answered 502. The package manager is now fetched once per
// machine and version by Pendulum's own process, checked against the hash Corepack is given, and each stage gets its
// own copy. Corepack here is a stand-in script that records how it was called; the registry is a counted fetch.
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fillManager, layManager, managerHash, managerOf } from "../scripts/lib/pm-cache.mjs";

test("#1034: a version is fetched once per machine against the registry's integrity; a cached one is laid with no request, as each stage's own copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-cache-"));
  const calls = join(dir, "calls");
  // Corepack's install folder for the version it is asked for, its record naming the hash it was given.
  const corepack = join(dir, "corepack");
  writeFileSync(
    corepack,
    `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const [name, rest] = process.argv.at(-1).split("@"), [version, hash] = rest.split("+");
fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
const at = path.join(process.env.COREPACK_HOME, "v1", name, version);
fs.mkdirSync(at, { recursive: true });
fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ name, version }));
fs.writeFileSync(path.join(at, ".corepack"), JSON.stringify({ locator: { name, reference: version }, bin: {}, hash }));
`,
    { mode: 0o755 },
  );
  const integrity = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
  const requests = [];
  const fetchFn = async (url) => (requests.push(url), { ok: true, json: async () => ({ dist: { integrity } }) });
  const root = join(dir, "cache");
  const spec = managerOf("pnpm@12.18.0");
  const [a, b] = await Promise.all([fillManager(spec, { root, fetchFn, corepack }), fillManager(spec, { root, fetchFn, corepack })]);
  assert.equal(a, b, "stages starting together share one fill");
  assert.deepEqual(requests, ["https://registry.npmjs.org/pnpm/12.18.0"]);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`install -g --cache-only pnpm@12.18.0+sha512.${"07".repeat(64)}`]);

  // The next stage's version is cached: no request, no Corepack; its copy is its own.
  const stage = join(dir, "stage-corepack");
  const laid = layManager(spec, await fillManager(spec, { root, fetchFn: () => assert.fail("no request for a cached version"), corepack: null }), stage);
  assert.equal(laid.laid, join(stage, "v1", "pnpm", "12.18.0"));
  writeFileSync(join(laid.laid, "package.json"), "{}");
  assert.equal(readFileSync(join(a, "package.json"), "utf8"), JSON.stringify({ name: "pnpm", version: "12.18.0" }));
  assert.equal(managerHash(laid.laid), `sha512.${"07".repeat(64)}`);

  // A hash packageManager names that the cached copy was not checked against: nothing laid; a URL is never a manager.
  const other = layManager(managerOf(`pnpm@12.18.0+sha512.${"08".repeat(64)}`), a, join(dir, "other"));
  assert.equal(other.laid, undefined);
  assert.equal(managerOf("pnpm@https://evil.test/pnpm.tgz"), null);
});
