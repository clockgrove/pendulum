import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { forkSealed } from "../scripts/lib/sealed.mjs";

const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const KEY = "-----BEGIN KEY-----\nsealed-key-1371\n-----END KEY-----";
// What a started process reports: whether it started with the key (its environment before the sealed pipe is read, and
// on Linux what /proc shows every process of its uid for as long as it lives), then the key as its own code reads it.
const REPORT = `import { readFileSync } from "node:fs";
const started = process.env.PENDULUM_INPUT_APP_PRIVATE_KEY !== undefined || (process.platform === "linux" && readFileSync("/proc/self/environ", "utf8").includes("sealed-key-1371"));
await import(${JSON.stringify(pathToFileURL(join(SCRIPTS, "lib", "sealed-env.mjs")).href)});
const out = JSON.stringify({ started, key: process.env.PENDULUM_INPUT_APP_PRIVATE_KEY, token: process.env.PENDULUM_APP_TOKEN, open: process.env.SEALED_TEST_OPEN });
process.send ? process.send(out) : process.stdout.write(out);`;
// Windows starts unsealed (scripts/sealed.sh): a native program inherits no descriptor from its shell there.
const posix = process.platform === "win32" && "no descriptor hand-off on Windows";

test("a job step's sealed start hands the script its credentials on a pipe: it starts with none in its environment (#1371)", { skip: posix }, () => {
  const out = execFileSync("bash", [join(SCRIPTS, "sealed.sh"), "--input-type=module", "-e", REPORT], { env: { ...process.env, PENDULUM_INPUT_APP_PRIVATE_KEY: KEY, SEALED_TEST_OPEN: "kept" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out), { started: false, key: KEY, open: "kept" });
});

test("a repository variable over the workflow's env block leaves the sealed start whole: its log never reaches the hand-off (#1408)", { skip: posix }, () => {
  const out = execFileSync("bash", [join(SCRIPTS, "sealed.sh"), "--input-type=module", "-e", REPORT], { env: { ...process.env, PENDULUM_INPUT_APP_PRIVATE_KEY: KEY, SEALED_TEST_OPEN: "kept", PENDULUM_VALIDATION: "true", PENDULUM_INPUT_VARS: JSON.stringify({ PENDULUM_VALIDATION: "npm test" }) }, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  assert.deepEqual(JSON.parse(out), { started: false, key: KEY, open: "kept" });
});

test("a sandbox stage's worker is forked sealed: the tokens reach it on its own pipe, never its start environment (#1371)", { skip: posix }, async () => {
  const script = join(mkdtempSync(join(tmpdir(), "sealed-")), "report.mjs");
  writeFileSync(script, REPORT);
  const child = forkSealed(script, [], { env: { ...process.env, PENDULUM_INPUT_APP_PRIVATE_KEY: KEY, PENDULUM_APP_TOKEN: "ghs_sealed", SEALED_TEST_OPEN: "kept" }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const said = await new Promise((resolve, reject) => child.once("message", resolve).once("exit", (code) => reject(new Error(`exited ${code} before reporting`))));
  assert.deepEqual(JSON.parse(said), { started: false, key: KEY, token: "ghs_sealed", open: "kept" });
});
