#!/usr/bin/env node
// A local stage's host (docs/LOCAL.md, Following a new pin): the process each stage of `serve`, `run` and `review` runs
// under, apart from the loop that started it, so a stage outlives that loop's process when serve starts again on a new
// pinned release (#1125). The loop starts this script once ("launch"), which starts it again in a session of its own
// ("host") and exits, so the host is no child of the loop's process, whatever image that process runs next. The host
// takes what the loop hands it on fd 3 (the token, the Pendulum App's notice credentials, the secrets to redact), starts
// the stage, gives it the token on its own fd 3, answers its notice-token requests over its IPC channel (app-token.mjs
// serveNotices), relays its output to its log file and the loop's terminal with every held secret redacted, passes a
// stop signal on to it, and once it has ended writes its exit code and signal (STAGE_EXIT) in its usage directory,
// where any loop of this checkout collects it. fd 3 stays open in the host until it exits: the loop that started it
// hears the end there, and a loop that took the stage up after a switch watches for the exit record.
//   node scripts/stage-host.mjs launch|host <usage-dir> <log prefix> <stage script> [stage args...]
import { spawn } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { noticeMinter, serveNotices } from "./lib/app-token.mjs";
import { appendOwn } from "./lib/fsafe.mjs";
import { holdSecrets, redactSecrets } from "./lib/inputs.mjs";

const HOST = fileURLToPath(import.meta.url);
/** The file a stage's host writes in its usage directory once the stage's process has ended: {code, signal}. */
export const STAGE_EXIT = "stage-exit.json";

/**
 * A stage's output, relayed line by line to its log file and this terminal, with every held secret (inputs.mjs
 * holdSecrets: the worker secrets' values) redacted. Whole lines only: a value split across two chunks is redacted
 * once its line is complete. `end()` relays a last line with no newline.
 */
export function stageRelay({ logFile, prefix, write = (s) => process.stdout.write(s) }) {
  let partial = "";
  const emit = (raw) => {
    const line = redactSecrets(raw);
    appendOwn(logFile, `${line}\n`);
    if (line.trim()) write(`${prefix} ${line}\n`);
  };
  return {
    push: (chunk) => {
      const parts = `${partial}${chunk}`.split("\n");
      partial = parts.pop();
      for (const p of parts) emit(p);
    },
    end: () => {
      if (partial) emit(partial);
      partial = "";
    },
  };
}

/** The end a stage's host recorded in `usageDir` ({code, signal}), or null for none: the stage runs, or its host was killed. */
export function stageExitOf(usageDir) {
  let r;
  try {
    r = JSON.parse(readFileSync(join(usageDir, STAGE_EXIT), "utf8"));
  } catch {
    return null;
  }
  return { code: Number.isInteger(r?.code) ? r.code : null, signal: typeof r?.signal === "string" ? r.signal : null };
}

/**
 * The loop's side: start `script` (`args`, `env`) under its host, its output relayed under `prefix` into `usageDir`'s
 * stage.log and this process's stdout and stderr, `payload` ({token, notice, secrets}) handed to the host alone. Resolves
 * `{pid, gone}` once the host runs: `pid`, the host's (a signal to it reaches the stage); `gone`, a promise that settles
 * when the host has ended (its exit record written, or it was killed). Rejects when no host started.
 */
export function launchStage({ script, args = [], env, usageDir, prefix, payload }) {
  return new Promise((resolve, reject) => {
    // fd 4 of the launch is this process's stdout, the host's own stdout; fd 3 carries the payload and stays the host's.
    const hop = spawn(process.execPath, [HOST, "launch", usageDir, prefix, script, ...args], { env, stdio: ["ignore", "pipe", "inherit", "pipe", 1] });
    let out = "";
    let exited = null;
    let read = false;
    // The launch's pid line is whole once its stdout has ended and the launch has exited, in either order.
    const settle = () => {
      if (!read || !exited) return;
      const pid = Number(out.trim());
      if (exited.code === 0 && Number.isInteger(pid) && pid > 1) resolve({ pid, gone });
      else reject(new Error(`the stage's host did not start (${exited.signal ?? `exit ${exited.code}`})`));
    };
    hop.stdout.on("data", (b) => (out += b));
    hop.stdout.on("end", () => {
      read = true;
      settle();
    });
    const line = hop.stdio[3];
    line.on("error", () => {});
    const gone = new Promise((done) => {
      line.on("end", done);
      line.on("close", done);
    });
    line.resume();
    line.end(JSON.stringify(payload ?? {}));
    hop.on("error", reject);
    hop.on("exit", (code, signal) => {
      exited = { code, signal };
      settle();
    });
  });
}

/** The launch: the host in a session of its own, which outlives this process; its pid on stdout. */
function launch(rest) {
  const child = spawn(process.execPath, [HOST, "host", ...rest], { detached: true, stdio: ["ignore", 4, 2, 3] });
  child.on("error", (e) => {
    process.stderr.write(`[pendulum] the stage's host could not start: ${e.message}\n`);
    process.exitCode = 1;
  });
  if (!child.pid) return;
  child.unref();
  process.stdout.write(`${child.pid}\n`);
}

/** The host: the stage, run to its end. */
function host([usageDir, prefix, script, ...args]) {
  let payload = {};
  try {
    payload = JSON.parse(readFileSync(3, "utf8") || "{}");
  } catch {
    // none: the stage reads no token and asks for no notice token
  }
  holdSecrets([...(Array.isArray(payload.secrets) ? payload.secrets : []), payload.token]);
  // The loop's terminal or log may be gone (a closed terminal): the stage's log file still gets every line.
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  const write = (s) => {
    try {
      process.stdout.write(s);
    } catch {
      // the terminal is gone
    }
  };
  const notice = payload.notice ?? null;
  const child = spawn(process.execPath, [script, ...args], { env: process.env, stdio: ["ignore", "pipe", "pipe", "pipe", ...(notice ? ["ipc"] : [])] });
  // A stop for the stage: it stops its harness and writes its spend (proc.mjs stopGroups); its end ends this process.
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(s, () => {
      try {
        child.kill(s);
      } catch {
        // gone
      }
    });
  }
  const relays = [child.stdout, child.stderr].map((stream) => {
    const r = stageRelay({ logFile: join(usageDir, "stage.log"), prefix, write });
    stream?.on("data", r.push);
    return r;
  });
  let over = false;
  const end = (rec) => {
    if (over) return;
    over = true;
    for (const r of relays) r.end();
    const file = join(usageDir, STAGE_EXIT);
    // Whole or not at all: a loop that reads it meanwhile finds none.
    writeFileSync(`${file}.part`, JSON.stringify(rec), { mode: 0o600 });
    renameSync(`${file}.part`, file);
    process.exit(0);
  };
  child.on("error", (e) => end({ code: null, signal: null, error: String(e?.message || e).slice(0, 200) }));
  if (!child.pid) return;
  child.stdio[3].on("error", () => {});
  child.stdio[3].end(typeof payload.token === "string" ? payload.token : "");
  if (notice) serveNotices(child, noticeMinter(notice));
  child.on("close", (code, signal) => end({ code, signal }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "launch") launch(rest);
  else if (mode === "host") host(rest);
  else {
    process.stderr.write("usage: stage-host.mjs launch|host <usage-dir> <log prefix> <stage script> [stage args...]\n");
    process.exitCode = 2;
  }
}
