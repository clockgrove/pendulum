#!/usr/bin/env node
// A local stage's host (docs/LOCAL.md, Following a new pin): the process each stage of `serve`, `run` and `review` runs
// under, apart from the loop that started it, so a stage outlives that loop's process when serve starts again on a new
// pinned release (#1125). The loop starts this script once ("launch"), which starts it again in a session of its own
// ("host") and exits, so the host is no child of the loop's process, whatever image that process runs next. The host
// takes what the loop hands it on fd 3 (the token, the Pendulum App's credentials and the loop's reader token, the secrets to redact, the
// stage's card), writes the stage's record (STAGE_RECORD: its own process and the card) and its temp directory's owner
// (its own pid, so no sweep takes the directory while it runs), then starts the stage, gives it the token on its own fd 3, answers its requests for a notice token and a reader token over its IPC channel (app-token.mjs
// serveNotices, serveReader), relays its output to its log file and the loop's terminal with every held secret redacted, passes a
// stop signal on to it, and once it has ended writes its exit code and signal (STAGE_EXIT) in its usage directory,
// where any loop of this checkout collects it. fd 3 stays open in the host until it exits: the loop that started it
// hears the end there, and a loop that took the stage up after a switch watches for the exit record.
//   node scripts/stage-host.mjs (launch <limit> | host) <usage-dir> <log prefix> <stage script> [stage args...]
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { noticeMinter, readerMinter, serveNotices, serveReader } from "./lib/app-token.mjs";
import { appendOwn, writeNew } from "./lib/fsafe.mjs";
import { holdSecrets, redactSecrets } from "./lib/inputs.mjs";
import { machineLimits } from "./lib/machine.mjs";
import { LOOK_MS, MEMORY_LIMIT, MEMORY_NOTE, scopeCommand, scopeProblem, stageMonitor } from "./lib/stage-memory.mjs";
import { PAUSE_SIGNAL, processRecord, sameProcess } from "./lib/proc.mjs";
import { pinDecision, runningName } from "./lib/release.mjs";

const HOST = fileURLToPath(import.meta.url);
/** The file a stage's host writes in its usage directory once the stage's process has ended: {code, signal}. */
export const STAGE_EXIT = "stage-exit.json";
/** There while a stage only waits for its required checks: its loop does not count its slot meanwhile (machine.mjs working). */
export const STAGE_IDLE = "stage-idle";
/** A local stage's current GitHub wait, for status and the tick line. */
export const STAGE_WAIT = "stage-wait.json";
/** The file in a stage's usage directory that names its host's process while it runs (proc.mjs processRecord), with its card. */
export const STAGE_RECORD = "stage-process.json";
/**
 * The form of STAGE_RECORD and STAGE_EXIT this release writes and reads, and of the signals its host passes on (`format` in the record). A loop takes up or
 * collects only a stage whose record has its own form; another release's stage is left to end, then resumed as paused.
 */
export const STAGE_FORMAT = 3;

/** The usage directories of Objective directory `ws` (one per stage started there: usage-<stage>-<time>), none when it cannot be read. */
export const usageDirs = (ws) => {
  try {
    return readdirSync(ws)
      .filter((d) => d.startsWith("usage-"))
      .map((d) => join(ws, d));
  } catch {
    return [];
  }
};

/**
 * A stage of this Objective still running on this machine (this loop's own, or one whose loop died), as {pid, file,
 * sure}, or null. A stage counts as running until its host's exit record (STAGE_EXIT) is there, while its record's process
 * is still that process (`sure`), or cannot be told apart from it (its start time unread or unrecorded): two stages on one clone is worse than a refusal. A record is
 * removed only when its process is known gone and names no loop to collect its end (leftHere).
 */
export function liveStage(ws) {
  for (const dir of usageDirs(ws)) {
    const file = join(dir, STAGE_RECORD);
    let rec;
    try {
      rec = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    // Its host's exit record says the stage has ended, as watchStage reads it: the host only finishes exiting, and its
    // pid lives on until reaped.
    const same = existsSync(join(dir, STAGE_EXIT)) ? false : sameProcess(rec);
    if (same !== false) return { pid: rec?.pid, file, sure: same === true, release: rec?.release ?? null };
    // Ended, its end not collected yet: serve collects it (leftHere), whichever loop of this release's started it.
    if (rec?.holder && rec.format === STAGE_FORMAT) continue;
    rmSync(file, { force: true });
  }
  return null;
}

/** A loop taking up another release's stage may have to recreate its lease before that stage reads it. */
export function stageReadsApp(ws, running) {
  const live = liveStage(ws);
  if (!live || live.release === runningName(running)) return true;
  const pin = "clockgrove/pendulum@";
  return !!live.release?.startsWith(pin) && !!pinDecision([live.release.slice(pin.length)], running).same;
}

/** Write `file` whole or not at all: a reader meanwhile finds the old one, or none. */
export function writeWhole(file, text) {
  writeFileSync(`${file}.part`, text, { mode: 0o600 });
  renameSync(`${file}.part`, file);
}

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
 * stage.log and this process's stdout and stderr, `payload` ({token, notice, reader, secrets, card}) handed to the host alone.
 * Resolves `{pid, gone}` once the host has written the stage's record (its process and `card`) and started the stage:
 * `pid`, the host's (a signal to it reaches the stage); `gone`, a promise that settles when the host has ended (its exit
 * record written, or it was killed). Rejects when no host started.
 */
export function launchStage({ script, args = [], env = process.env, usageDir, prefix, payload, home }) {
  const { stageBytes } = machineLimits({ home }).pressure;
  const limit = scopeProblem(stageBytes) ? 0 : stageBytes;
  // The user bus is the launcher's. Hand the stage its exact environment on fd 3, including its own runtime directory.
  const { XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, PATH } = process.env;
  const hostEnv = limit ? { ...env, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS, PATH } : env;
  return new Promise((resolve, reject) => {
    // fd 4 of the launch is this process's stdout, the host's own stdout; fd 3 carries the payload and stays the host's.
    // In a session of its own: a Ctrl-C to this process's group never ends it before it has told this process its host.
    const hop = spawn(process.execPath, [HOST, "launch", String(limit), usageDir, prefix, script, ...args], { env: hostEnv, detached: true, stdio: ["ignore", "pipe", "inherit", "pipe", 1] });
    let out = "";
    let exited = null;
    let read = false;
    // The launch's pid line is whole once its stdout has ended and the launch has exited, in either order.
    const settle = () => {
      if (!read || !exited) return;
      const pid = Number(out.trim());
      if (exited.code === 0 && Number.isInteger(pid) && pid > 1) return resolve({ pid, gone });
      // A host that named its stage and is gone ran no stage: its record and exit record go, so no loop takes it for
      // one (local.mjs leftHere). One that still runs keeps its record: the loop watches for its end.
      dropDeadRecord(usageDir);
      reject(new Error(`the stage's host did not start (${exited.signal ?? `exit ${exited.code}`})`));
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
    line.end(JSON.stringify(limit ? { ...payload, limit, env } : payload ?? {}));
    hop.on("error", reject);
    hop.on("exit", (code, signal) => {
      exited = { code, signal };
      settle();
    });
  });
}

/**
 * The stage record in `usageDir` after launchStage rejected: a host that named its stage and still runs it (or may:
 * proc.mjs sameProcess could not tell), whose end the loop watches for; else null, its record and exit record removed
 * when the host it names is gone (dropDeadRecord), so no loop takes it for a stage. Its host may have ended since
 * launchStage's own check.
 */
export function hostAfterFailedLaunch(usageDir) {
  dropDeadRecord(usageDir);
  try {
    return JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
  } catch {
    return null;
  }
}

/** Remove the stage record in `usageDir`, and its exit record, when it names a host that is gone. */
function dropDeadRecord(usageDir) {
  let rec;
  try {
    rec = JSON.parse(readFileSync(join(usageDir, STAGE_RECORD), "utf8"));
  } catch {
    return;
  }
  if (sameProcess(rec) !== false) return;
  for (const f of [STAGE_RECORD, STAGE_EXIT]) rmSync(join(usageDir, f), { force: true });
}

/**
 * The launch: the host in a session of its own, which outlives this process; its pid on stdout once it has written the
 * stage's record and started the stage. It runs in a session of its own (launchStage), and a stop signal meanwhile is
 * the loop's to pass on, never this process's end: the loop never takes a host it has not heard of for one that did
 * not start.
 */
function launch([limit, ...rest]) {
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});
  const [cmd, ...args] = scopeCommand(Number(limit), [process.execPath, HOST, "host", ...rest]);
  const child = spawn(cmd, args, { detached: true, stdio: ["ignore", 4, 2, 3, "pipe"] });
  child.on("error", (e) => {
    process.stderr.write(`[pendulum] the stage's host could not start: ${e.message}\n`);
    process.exitCode = 1;
  });
  if (!child.pid) return;
  child.unref();
  let said = "";
  const ready = child.stdio[4];
  ready.on("data", (b) => (said += b));
  ready.on("error", () => {});
  ready.on("close", () => {
    if (said.trim() !== "started") {
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${child.pid}\n`);
    process.exit(0);
  });
}

/** The second stop uses the stage's normal memory signal, with a distinct cause in its record. */
function watchLimit(look, { usageDir, stageTmp }, prefix, write, child) {
  const file = join(usageDir, STAGE_RECORD);
  const log = stageRelay({ logFile: join(usageDir, "stage.log"), prefix, write });
  let reason = null;
  let said = "";
  const timer = setInterval(() => {
    const step = look();
    if (!step?.reason) return;
    log.push(`${step.reason}\n`);
    said += `${step.reason}\n`;
    try {
      if (stageTmp) {
        // The agent can write there. A new file under a name it cannot know, renamed, opens nothing it put there.
        const part = join(stageTmp, randomUUID());
        writeNew(part, said);
        renameSync(part, join(stageTmp, MEMORY_NOTE));
      }
    } catch {
      // The agent still sees its command killed, and the log has the reason.
    }
    if (!step.exit) return;
    clearInterval(timer);
    reason = step.reason;
    writeWhole(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), memoryLimit: reason }));
    child.kill(PAUSE_SIGNAL);
  }, LOOK_MS);
  child.once("exit", () => {
    clearInterval(timer);
    // A stop before the stage installed its listener still has a cause, also for a loop taking it up.
    const result = join(usageDir, "result.json");
    if (reason && !existsSync(result)) writeWhole(result, JSON.stringify({ exit: MEMORY_LIMIT, reason }));
  });
}

/** The host: the stage, run to its end. */
function host([usageDir, prefix, script, ...args]) {
  // Without the payload a scoped host has no safe environment for the stage. Fail before naming it.
  const payload = JSON.parse(readFileSync(3, "utf8"));
  const look = payload.limit && stageMonitor(payload.limit);
  holdSecrets([...(Array.isArray(payload.secrets) ? payload.secrets : []), payload.token, payload.reader?.token]);
  const card = payload.card ?? {};
  // Named before the stage starts, so no start on this machine runs a second stage beside it (local.mjs liveStage) and
  // a loop of this checkout collects its end; its temp directory is this process's while it runs (fsafe.mjs sweepOwned).
  try {
    writeWhole(join(usageDir, STAGE_RECORD), JSON.stringify({ ...processRecord(process.pid), format: STAGE_FORMAT, scopeBytes: payload.limit ?? 0, ...card }));
    if (card.stageTmp) writeWhole(`${card.stageTmp}.pid`, `${process.pid}\n`);
  } catch (e) {
    // No stage runs: nothing names one (launchStage drops what a host killed here leaves).
    rmSync(join(usageDir, STAGE_RECORD), { force: true });
    process.stderr.write(`[pendulum] the stage's host could not name its stage: ${String(e?.message || e).slice(0, 200)}\n`);
    process.exit(1);
  }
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
  const env = payload.limit ? payload.env : process.env;
  const child = spawn(process.execPath, [script, ...args], { env, stdio: ["ignore", "pipe", "pipe", "pipe", ...(notice ? ["ipc"] : [])] });
  // A stop for the stage: it stops its harness and writes its spend (proc.mjs stopGroups); its end ends this process.
  for (const s of ["SIGTERM", "SIGINT", "SIGHUP", PAUSE_SIGNAL]) {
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
    // Whole or not at all: a loop that reads it meanwhile finds none.
    writeWhole(join(usageDir, STAGE_EXIT), JSON.stringify(rec));
    process.exit(0);
  };
  child.on("error", (e) => end({ code: null, signal: null, error: String(e?.message || e).slice(0, 200) }));
  // Started: the launch tells the loop (fd 4), and goes.
  try {
    writeFileSync(4, child.pid ? "started\n" : "failed\n");
  } catch {
    // the launch is gone: the loop finds the stage by its record
  }
  try {
    closeSync(4);
  } catch {
    // never opened
  }
  if (!child.pid) return;
  if (look) watchLimit(look, { usageDir, stageTmp: card.stageTmp }, prefix, write, child);
  child.stdio[3].on("error", () => {});
  child.stdio[3].end(typeof payload.token === "string" ? payload.token : "");
  if (notice) {
    serveNotices(child, noticeMinter(notice));
    serveReader(child, readerMinter(notice, payload.reader ?? null));
  }
  child.on("close", (code, signal) => end({ code, signal }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === "launch") launch(rest);
  else if (mode === "host") host(rest);
  else {
    process.stderr.write("usage: stage-host.mjs (launch <limit> | host) <usage-dir> <log prefix> <stage script> [stage args...]\n");
    process.exitCode = 2;
  }
}
