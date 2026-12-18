import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { forkSealed } from "../scripts/lib/sealed.mjs";

const SCRIPTS = join(import.meta.dirname, "..", "scripts");
const KEY = "-----BEGIN KEY-----\nsealed-key-1371\n-----END KEY-----";
// What a started process reports: the key as its own code reads it, and whether its start environment, which /proc
// shows every process of its uid for as long as it lives, holds it.
const REPORT = `import ${JSON.stringify(pathToFileURL(join(SCRIPTS, "lib", "sealed-env.mjs")).href)};
import { readFileSync } from "node:fs";
const out = JSON.stringify({ key: process.env.PENDULUM_INPUT_APP_PRIVATE_KEY, token: process.env.PENDULUM_APP_TOKEN, open: process.env.SEALED_TEST_OPEN, started: readFileSync("/proc/self/environ", "utf8").includes("sealed-key-1371") });
process.send ? process.send(out) : process.stdout.write(out);`;
const linux = process.platform !== "linux" && "reads /proc/<pid>/environ";

test("a job step's sealed start hands the script its credentials on a pipe: its start environment holds none (#1371)", { skip: linux }, () => {
  const out = execFileSync("bash", [join(SCRIPTS, "sealed.sh"), "--input-type=module", "-e", REPORT], { env: { ...process.env, PENDULUM_INPUT_APP_PRIVATE_KEY: KEY, SEALED_TEST_OPEN: "kept" }, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out), { key: KEY, open: "kept", started: false });
});

test("a sandbox stage's worker is forked sealed: the tokens reach it on its own pipe, never its start environment (#1371)", { skip: linux }, async () => {
  const script = join(tmpdir(), "sealed-report.mjs");
  writeFileSync(script, REPORT);
  const child = forkSealed(script, [], { env: { ...process.env, PENDULUM_INPUT_APP_PRIVATE_KEY: KEY, PENDULUM_APP_TOKEN: "ghs_sealed", SEALED_TEST_OPEN: "kept" }, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const said = await new Promise((resolve, reject) => child.once("message", resolve).once("exit", (code) => reject(new Error(`exited ${code} before reporting`))));
  assert.deepEqual(JSON.parse(said), { key: KEY, token: "ghs_sealed", open: "kept", started: false });
});
