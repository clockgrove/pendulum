#!/usr/bin/env node
// The sandbox probe's launcher (lib/probe.mjs, `pendulum doctor --probe`): runs one command as `srt -s SETTINGS -- ...`
// does, through srt's public library exports (SandboxManager, SandboxRuntimeConfigSchema: what its CLI runs), with the
// same settings file, then writes what srt refused while it ran to OUT as JSON lines, and exits with the command's code:
// `{host, port}` for each destination srt's proxy asked about and was refused (its ask callback, handed the host and
// port as fields), `{line}` for each violation its monitors recorded (a socket or process start, as srt words it). srt's CLI keeps those in its own process's memory and never hands them out (#759).
// Used by the probe alone: a stage's commands run under the CLI. A failure of this launcher itself (srt missing, its
// library not loading, its sandbox not starting) is no gap of the repository's: it is written to OUT.error, exit 125.
//   node probe-srt.mjs SETTINGS OUT -- COMMAND [ARGS...]
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { whichSync } from "./proc.mjs";

const TOOL_ERROR_EXIT = 125;

const [settings, out, dashes, ...inner] = process.argv.slice(2);
if (!settings || !out || dashes !== "--" || !inner.length) {
  process.stderr.write("usage: node probe-srt.mjs SETTINGS OUT -- COMMAND [ARGS...]\n");
  process.exit(64);
}
const toolError = (why) => {
  writeFileSync(`${out}.error`, `${String(why).slice(0, 500)}\n`);
  process.stderr.write(`probe-srt: ${why}\n`);
  process.exit(TOOL_ERROR_EXIT);
};
// Each word single-quoted for the shell srt's wrapped command runs under.
const quote = (args) => args.map((a) => `'${String(a).replace(/'/g, `'\\''`)}'`).join(" ");

let SandboxManager;
let wrapped;
const seen = new Set();
const refused = new Set();
try {
  const srt = whichSync("srt");
  if (!srt) throw new Error("srt is not on PATH");
  // srt's package entry (its `main`, dist/index.js), beside the CLI the `srt` link resolves to.
  const lib = await import(pathToFileURL(join(dirname(realpathSync(srt)), "index.js")).href);
  SandboxManager = lib.SandboxManager;
  const parsed = lib.SandboxRuntimeConfigSchema.safeParse(JSON.parse(readFileSync(settings, "utf8")));
  if (!parsed.success) throw new Error(`${settings} does not hold a valid srt config`);
  // srt asks about each host no rule of the settings decides (Pendulum's settings deny none outright and leave the
  // allow list open to the ask): every ask is a refusal, recorded by its fields, as srt refuses with no callback.
  const refuse = SandboxManager.askCallbackDenyReason === true ? { allow: false, reason: "host is not on the allow list" } : false;
  await SandboxManager.initialize(parsed.data, async ({ host, port }) => {
    refused.add(JSON.stringify({ host: String(host), port: Number.isInteger(port) ? port : null }));
    return refuse;
  });
  // The store keeps only its last 100 events: each one is taken as it comes, once per distinct line.
  SandboxManager.getSandboxViolationStore().subscribe((list) => {
    for (const v of list) seen.add(String(v.line || ""));
  });
  wrapped = await SandboxManager.wrapWithSandbox(quote(inner));
} catch (e) {
  toolError(`srt's library could not run the command: ${e?.message || e}`);
}
const child = spawn(wrapped, { shell: true, stdio: "inherit" });
const forward = (sig) => child.kill(sig);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
child.on("exit", (code, signal) => {
  SandboxManager.cleanupAfterCommand();
  for (const v of SandboxManager.getSandboxViolationStore().getViolations()) seen.add(String(v.line || ""));
  const lines = [...refused, ...[...seen].filter(Boolean).map((line) => JSON.stringify({ line }))];
  writeFileSync(out, `${lines.join("\n")}${lines.length ? "\n" : ""}`, { flag: "a" });
  process.exit(signal ? 1 : (code ?? 1));
});
child.on("error", (e) => toolError(`the sandboxed command did not start: ${e.message}`));
