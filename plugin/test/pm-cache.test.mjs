// #1034: every local stage had its own Corepack home, so eight stages that started together each downloaded the same
// pnpm through the sandbox's proxy, and three Blocked when it answered 502. The package manager is now fetched once per
// machine and version by Pendulum's own process, checked, and each stage gets its own copy. Corepack here is a stand-in
// script that records how it was called; the registry is a counted fetch.
import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fillManager, hostPlatform, layManager, managerDir, managerHash, managerOf } from "../scripts/lib/pm-cache.mjs";

const SIGNED = `sha512.${"07".repeat(64)}`;

/**
 * A stand-in Corepack in `dir`: it writes the install folder for the version it is asked for, its record naming
 * `records` (else the hash it was given, else SIGNED, the integrity Corepack checked the registry's signature of), with
 * `optional` as its package.json's optionalDependencies. Each call is appended to `<dir>/calls`.
 */
function standIn(dir, { records = null, optional = {} } = {}) {
  const corepack = join(dir, `corepack-${Math.random().toString(36).slice(2)}`);
  writeFileSync(
    corepack,
    `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const [name, rest] = process.argv.at(-1).split("@"), [version, hash] = rest.split("+");
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, process.argv.slice(2).join(" ") + "\\n");
const at = path.join(process.env.COREPACK_HOME, "v1", name, version);
fs.mkdirSync(at, { recursive: true });
fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ name, version, optionalDependencies: ${JSON.stringify(optional)} }));
fs.writeFileSync(path.join(at, ".corepack"), JSON.stringify({ locator: { name, reference: version }, bin: {}, hash: ${JSON.stringify(records)} ?? hash ?? ${JSON.stringify(SIGNED)} }));
`,
    { mode: 0o755 },
  );
  return corepack;
}

test("#1034: a version is fetched once per machine, Corepack checking the registry's signature; a cached one is laid with no request, as each stage's own copy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-cache-"));
  const corepack = standIn(dir);
  const requests = [];
  const fetchFn = async (url) => (requests.push(url), assert.fail(`no registry request for a manager with no optional dependency: ${url}`));
  const root = join(dir, "cache");
  const spec = managerOf("pnpm@12.18.0");
  const [a, b] = await Promise.all([fillManager(spec, { root, fetchFn, corepack }), fillManager(spec, { root, fetchFn, corepack })]);
  assert.equal(a, b, "stages starting together share one fill");
  assert.deepEqual(requests, []);
  assert.deepEqual(readFileSync(join(dir, "calls"), "utf8").trim().split("\n"), ["install -g --cache-only pnpm@12.18.0"], "no hash given: Corepack checks the registry's signature itself");

  // The next stage's version is cached: no request, no Corepack; its copy is its own.
  const stage = join(dir, "stage-corepack");
  const laid = layManager(spec, await fillManager(spec, { root, fetchFn, corepack: null }), stage);
  assert.equal(laid.laid, join(stage, "v1", "pnpm", "12.18.0"));
  writeFileSync(join(laid.laid, "package.json"), "{}");
  assert.equal(JSON.parse(readFileSync(join(a, "package.json"), "utf8")).name, "pnpm");
  assert.equal(managerHash(laid.laid), SIGNED);

  // A hash packageManager names that the cached copy was not checked against: nothing laid; a URL is never a manager.
  assert.equal(layManager(managerOf(`pnpm@12.18.0+sha512.${"08".repeat(64)}`), a, join(dir, "other")).laid, undefined);
  assert.equal(managerOf("pnpm@https://evil.test/pnpm.tgz"), null);
});

test("#1034: a fill whose Corepack record or platform tarball does not match its hash caches nothing, and the stage falls back to its own Corepack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pm-cache-bad-"));
  const root = join(dir, "cache");
  const pinned = managerOf(`pnpm@12.18.0+sha512.${"01".repeat(64)}`);
  const wrongRecord = await fillManager(pinned, { root, fetchFn: () => assert.fail("no request"), corepack: standIn(dir, { records: SIGNED }) }).then(() => null, (e) => e);
  assert.ok(wrongRecord instanceof Error);
  assert.equal(existsSync(managerDir(pinned, root)), false);

  // The platform package's tarball is not the one its registry record's integrity names.
  const fetchFn = async (url) => (url.endsWith(".tgz") ? { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } : { ok: true, json: async () => ({ ...hostPlatform(), os: [], cpu: [], libc: [], dist: { integrity: `sha512-${Buffer.alloc(64, 9).toString("base64")}` } }) });
  const spec = managerOf("pnpm@12.18.1");
  const wrongTarball = await fillManager(spec, { root, fetchFn, corepack: standIn(dir, { optional: { "@pnpm/exe.test": "12.18.1" } }) }).then(() => null, (e) => e);
  assert.ok(wrongTarball instanceof Error);
  assert.equal(existsSync(managerDir(spec, root)), false);
});
