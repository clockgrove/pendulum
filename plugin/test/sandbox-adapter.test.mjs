import "./temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SandboxError, checkCreateSpec, openSandbox } from "../scripts/lib/adapters/sandbox.mjs";
import { open, userCommand } from "../scripts/lib/adapters/sandbox-vercel.mjs";
import { NPM_CI, VERCEL_SDK_SOURCE, loadVercelSdk, sdkCacheDir, sdkCommand, sdkEntry } from "../scripts/lib/adapters/vercel-sdk.mjs";

const spec = { vcpus: 1, timeoutMs: 60_000, tags: { pendulum: "objective", issue: "12" }, network: { allow: ["registry.npmjs.org", "*.github.com"] } };
const code = (fn) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof SandboxError, `a SandboxError, got ${e}`);
    return e.code;
  }
  return "no error";
};

test("create spec: sizes, tags and the network allow-list are checked; an image and a snapshot together are refused", () => {
  assert.deepEqual(checkCreateSpec(spec).network, { allow: ["registry.npmjs.org", "*.github.com"] });
  assert.equal(checkCreateSpec({ ...spec, network: "none" }).network, "none");
  for (const bad of [{ vcpus: 0 }, { timeoutMs: 10 }, { image: "a", snapshot: "b" }, { tags: { a: "1", b: "2", c: "3", d: "4", e: "5", f: "6" } }, { tags: { k: "has space" } }, { network: { allow: ["https://x.com/"] } }, { network: "some" }])
    assert.equal(code(() => checkCreateSpec({ ...spec, ...bad })), "invalid", JSON.stringify(bad));
});

test("as another user: the sudo command line carries env names, never a value", () => {
  const { cmd, args } = userCommand({ user: "pendulum-agent", home: "/home/pendulum-agent", env: { MODEL_KEY: "sk-secret-value" }, argv: ["node", "x.js"] });
  assert.equal(cmd, "sudo");
  assert.deepEqual(args.slice(0, 4), ["-n", "-u", "pendulum-agent", "--"]);
  assert.ok(args.includes("PATH LANG TERM MODEL_KEY"));
  assert.ok(!args.some((a) => a.includes("sk-secret-value")));
  assert.deepEqual(args.slice(-2), ["node", "x.js"]);
});

test("open: an unknown vendor is unsupported; missing credentials are named, never echoed", async () => {
  await assert.rejects(openSandbox("nope"), (e) => e.code === "unsupported");
  await assert.rejects(open({ VERCEL_TOKEN: "tok-value" }), (e) => e.code === "auth" && /VERCEL_TEAM_ID, VERCEL_PROJECT_ID/.test(e.message) && !e.message.includes("tok-value"));
});

test("the Vercel SDK installs on first use from the adapter's lockfile into a folder keyed by its hash, and again only for a changed lockfile (#750)", async () => {
  const root = mkdtempSync(join(tmpdir(), "sdk-"));
  const [home, bin, source, calls] = [join(root, "home"), join(root, "bin"), join(root, "source"), join(root, "calls")];
  mkdirSync(bin);
  mkdirSync(source);
  // npm: logs its call, then installs @vercel/sandbox at the version the lockfile in its folder pins.
  const npm = `#!${process.execPath}
const fs = require("node:fs");
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");
const at = "node_modules/@vercel/sandbox";
fs.mkdirSync(at, { recursive: true });
fs.writeFileSync(at + "/package.json", JSON.stringify({ type: "module", exports: { ".": { import: "./index.js", require: "./index.cjs" } } }));
fs.writeFileSync(at + "/index.js", "export const Sandbox = { version: " + JSON.stringify(lock.packages[at].version) + " }; export const Snapshot = {};");
`;
  writeFileSync(join(bin, "npm"), npm, { mode: 0o755 });
  for (const f of ["package.json", "package-lock.json"]) copyFileSync(join(VERCEL_SDK_SOURCE, f), join(source, f));
  const lock = () => readFileSync(join(source, "package-lock.json"));
  const pinned = JSON.parse(lock()).packages["node_modules/@vercel/sandbox"].version;
  const folder = () => join(sdkCacheDir(home), createHash("sha256").update(lock()).digest("hex"));
  const ran = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const env = { PATH: bin, HOME: home };

  const first = await loadVercelSdk({ source, home, env });
  assert.equal(first.Sandbox.version, pinned, "the version the adapter's lockfile pins");
  assert.deepEqual(ran().map((c) => c.args), [NPM_CI], "npm ci, install scripts off");
  assert.ok(existsSync(join(folder(), "installed.json")) && existsSync(join(folder(), "node_modules/@vercel/sandbox/index.js")), "in the folder named by the lockfile's SHA-256, marked whole");
  assert.notEqual(ran()[0].cwd, folder(), "installed beside it, then renamed into place");

  await loadVercelSdk({ source, home, env });
  assert.equal(ran().length, 1, "a second use runs no npm");

  const changed = JSON.parse(lock());
  changed.packages["node_modules/@vercel/sandbox"].version = "9.9.9";
  writeFileSync(join(source, "package-lock.json"), JSON.stringify(changed, null, 2));
  const again = await loadVercelSdk({ source, home, env });
  assert.equal(again.Sandbox.version, "9.9.9");
  assert.equal(ran().length, 2, "a changed lockfile installs again");
  assert.equal(readdirSync(sdkCacheDir(home)).length, 2, "two installs, no temp folder left");

  changed.packages["node_modules/@vercel/sandbox"].version = "9.9.10";
  writeFileSync(join(source, "package-lock.json"), JSON.stringify(changed));
  await assert.rejects(loadVercelSdk({ source, home, env: { PATH: join(root, "none"), HOME: home } }), (e) => e instanceof SandboxError && e.code === "unavailable" && e.message.includes("npm is not on PATH") && e.message.includes(sdkCommand()));
  assert.equal(readdirSync(sdkCacheDir(home)).length, 2, "a failed install leaves nothing");
  assert.equal(sdkEntry({ exports: { ".": { import: { types: "./i.d.ts", node: "./n.js", default: "./d.js" } } } }), "./d.js", "import conditions: default, then node");
  assert.equal(sdkEntry({ exports: { ".": { require: "./i.cjs" } }, main: "./m.cjs" }), "./m.cjs", "else main");
});
