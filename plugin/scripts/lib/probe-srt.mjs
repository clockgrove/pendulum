#!/usr/bin/env node
// The sandbox probe's launcher (lib/probe.mjs, `pendulum doctor --probe`): runs one command as `srt -s SETTINGS -- ...`
// does, through srt's own library (the SandboxManager its CLI runs), with the same settings file, then writes the
// violations srt's proxy and monitors recorded while it ran to OUT, one line each, and exits with the command's code.
// srt's CLI keeps those in its own process's memory and never hands them out (#759); this launcher is that CLI's Linux
// and macOS path with the read added. Used by the probe alone: a stage's commands run under the CLI.
//   node probe-srt.mjs SETTINGS OUT -- COMMAND [ARGS...]
import { spawn } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { whichSync } from "./proc.mjs";

const [settings, out, dashes, ...inner] = process.argv.slice(2);
if (!settings || !out || dashes !== "--" || !inner.length) {
  process.stderr.write("usage: node probe-srt.mjs SETTINGS OUT -- COMMAND [ARGS...]\n");
  process.exit(64);
}
const srt = whichSync("srt");
if (!srt) {
  process.stderr.write("probe-srt: srt is not on PATH\n");
  process.exit(127);
}
// srt's package: its CLI is dist/cli.js, the library beside it.
const dist = dirname(realpathSync(srt));
const load = (f) => import(pathToFileURL(join(dist, f)).href);
const { SandboxManager } = await load("index.js");
const { loadConfig } = await load("utils/config-loader.js");
const { quote } = await load("utils/shell-quote.js");
const loaded = loadConfig(settings);
if (loaded.kind !== "ok") {
  process.stderr.write(`probe-srt: ${settings} is not usable (${loaded.kind}${loaded.reason ? `: ${loaded.reason}` : ""}); refusing to run with srt's defaults\n`);
  process.exit(1);
}
await SandboxManager.initialize(loaded.config);
// The store keeps only its last 100 events: each one is taken as it comes, once per distinct line.
const seen = new Set();
SandboxManager.getSandboxViolationStore().subscribe((list) => {
  for (const v of list) seen.add(String(v.line || ""));
});
const wrapped = await SandboxManager.wrapWithSandbox(quote(inner));
const child = spawn(wrapped, { shell: true, stdio: "inherit" });
const forward = (sig) => child.kill(sig);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
child.on("exit", (code, signal) => {
  SandboxManager.cleanupAfterCommand();
  for (const v of SandboxManager.getSandboxViolationStore().getViolations()) seen.add(String(v.line || ""));
  const lines = [...seen].filter(Boolean);
  writeFileSync(out, `${lines.join("\n")}${lines.length ? "\n" : ""}`, { flag: "a" });
  process.exit(signal ? 1 : (code ?? 1));
});
child.on("error", (e) => {
  process.stderr.write(`probe-srt: ${e.message}\n`);
  process.exit(1);
});
