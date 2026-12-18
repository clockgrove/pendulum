// The agent asks Pendulum for something its sandbox holds no credential for (#1074 Git LFS files, #1384 CI results):
// a helper Pendulum lays in a hand-off directory of the agent's makes an answer pipe (`ans-<id>`, a FIFO it holds open),
// writes one request file (`req-<16 hex>`) and blocks reading the pipe. Pendulum, on its trusted side, wakes on the
// request's arrival, reads it through the agent's sandbox (handoff.mjs takeRequests), does the work with its own token,
// writes any file it hands over there, and writes the answer's lines into the pipe the same way (sayRequestLine). No
// token reaches the agent, and every route works alike: the directory is the agent's own, written and read as the agent.
//
// One listener per stage covers every request directory, and nothing in it waits on a clock:
// - where Pendulum's own process can list the directories (local mode: the agent's temp folder is readable), it watches
//   them with fs.watch and, on each event, checks from its side that a request is there (hostSees) before reading;
// - else (a runner, where the agent's folder is closed to Pendulum's user) a watcher runs as the agent in its sandbox
//   (REQUEST_WATCH), printing a line for each request file that arrives; Pendulum wakes on that line. The reap after
//   each agent run kills the agent's processes, the watcher with them, so it is started again as each run starts
//   (proc.mjs onAgentRun); requests only come from the agent's own runs.
import { watch } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { backend } from "./backend.mjs";
import { putRequestFiles, sayRequestLine, takeRequests } from "./handoff.mjs";
import { log } from "./inputs.mjs";
import { exec, onAgentRun } from "./proc.mjs";

/** A request file's name: the helper's random id. */
const REQUEST_NAME = /^req-[0-9a-f]{16}$/;

/**
 * The watcher run as the agent (a runner): one fs.watch per directory given, a line `<index> <name>` for each request
 * file renamed into one (the helper writes it whole, then renames it), and `ready` once every watch is set, after which
 * Pendulum looks once (a request made while no watcher ran). It ends when a directory goes or its watch fails.
 */
export const REQUEST_WATCH = String.raw`
const fs = require("fs");
const dirs = process.argv.slice(1);
const NAME = /^req-[0-9a-f]{16}$/;
dirs.forEach((d, i) => {
  const w = fs.watch(d, (ev, name) => { if (ev === "rename" && (!name || NAME.test(name))) process.stdout.write(i + " " + (name || "-") + "\n"); });
  w.on("error", () => process.exit(1));
});
process.stdout.write("ready\n");
`;

/** How Pendulum reads, writes and answers in a request directory: in the agent's sandbox (handoff.mjs). */
export const REQUEST_IO = Object.freeze({ take: takeRequests, put: putRequestFiles, say: sayRequestLine });

/**
 * Whether a request file is in `dir`, from Pendulum's side: the directory itself, never a link the agent put in its
 * place (that would answer for a directory of Pendulum's choosing), listed without blocking and only up to the first
 * request; null when Pendulum's user cannot list it (a runner: the watcher in the agent's sandbox tells instead).
 */
export async function hostSees(dir) {
  try {
    const at = await lstat(dir);
    if (!at.isDirectory()) return false;
    let seen = false;
    for await (const e of await opendir(dir)) {
      if (!e.isFile() || !REQUEST_NAME.test(e.name)) continue;
      seen = true;
      break;
    }
    const now = await lstat(dir);
    return seen && now.isDirectory() && now.ino === at.ino && now.dev === at.dev;
  } catch (e) {
    return e.code === "ENOENT" ? false : null;
  }
}

/**
 * The stage's one listener for its request directories. `routes`: each {dir, helper: {name, text}, serve, what}; its
 * helper is laid first, and a route whose helper cannot be laid is left out (logged). Requests of one route are served
 * one at a time by `serve(name, text, {answer, put, signal})`: `answer(id, line)` writes a line into the helper's
 * answer pipe, `put(files)` writes files there whole ({name: {text, mode?}}), `signal` aborts at stop(). `what` names
 * the route's requests in the log. Returns null when no route is open, else {has(route), stop(), look()} (look: read
 * every route now; tests).
 */
export async function openStageRequests({ env, routes, io = REQUEST_IO }) {
  const open = [];
  for (const r of routes) {
    try {
      await io.put(r.dir, { [r.helper.name]: { text: r.helper.text, mode: 0o755 } }, env);
      open.push(r);
    } catch (e) {
      log(`${r.what}: the helper could not be laid (${String(e?.message || e).slice(0, 160)}); the agent cannot ask for them`);
    }
  }
  if (!open.length) return null;
  // stop() ends a request in flight (its `signal`).
  const ending = new AbortController();
  let stopped = false;
  const lanes = open.map((route) => {
    const put = (files) => io.put(route.dir, files, env);
    const answer = (id, line) =>
      io.say(route.dir, `ans-${id}`, line, env).then(
        (r) => r?.gone && log(`${route.what} ${id}: no helper reads the answer (${r.gone})`),
        (e) => log(`${route.what} ${id}: answer not written (${String(e?.message || e).slice(0, 120)})`),
      );
    // One drain at a time per route: a wake while one runs makes it read once more when it ends. Each read takes up
    // to a batch (handoff.mjs take), so it reads again until one finds none.
    let busy = null;
    let again = false;
    const drain = () => {
      if (stopped) return Promise.resolve();
      if (busy) {
        again = true;
        return busy;
      }
      busy = (async () => {
        do {
          again = false;
          try {
            for (;;) {
              const got = Object.entries(await io.take(route.dir, env));
              if (!got.length || stopped) break;
              for (const [name, text] of got) if (!stopped) await route.serve(name, text, { answer, put, signal: ending.signal });
            }
          } catch (e) {
            log(`${route.what}: ${String(e?.message || e).slice(0, 160)}`);
          }
        } while (again && !stopped);
      })().finally(() => {
        busy = null;
      });
      return busy;
    };
    return { route, drain };
  });
  const look = () => Promise.all(lanes.map((l) => l.drain()));
  const ends = [];
  const host = (await Promise.all(open.map((r) => hostSees(r.dir)))).every((s) => s !== null);
  if (host) {
    // Pendulum can list every directory: it watches them itself, and reads only once it sees a request there.
    for (const l of lanes) {
      const w = watch(l.route.dir, () => hostSees(l.route.dir).then((seen) => seen && l.drain()));
      w.on("error", (e) => log(`${l.route.what}: the directory's watch ended (${String(e?.message || e).slice(0, 120)})`));
      ends.push(() => w.close());
    }
    look();
  } else {
    // A watcher in the agent's sandbox, started as each agent run starts when none is running, and again after a reap
    // while another lane's run goes on.
    let child = null;
    const start = (phase) => {
      // After a reap the watcher may be gone though its end is not yet seen: a new one starts in its place.
      if (phase === "reaped" && child) {
        child.ctl.abort();
        child = null;
      }
      if (stopped || child) return;
      const ctl = new AbortController();
      const [cmd, args] = backend(env).sandbox.command([process.execPath, "-e", REQUEST_WATCH, ...open.map((r) => r.dir)], env);
      const onLine = (line) => {
        if (line === "ready") return void look();
        lanes[Number(line.split(" ")[0])]?.drain();
      };
      child = { ctl };
      exec(cmd, args, { env, onLine, signal: ctl.signal })
        .then(
          (r) => !stopped && !r.stopped && log(`request watcher ended (exit ${r.code ?? r.signal}); it starts again with the agent's next run`),
          (e) => log(`request watcher could not start (${String(e?.message || e).slice(0, 120)})`),
        )
        .finally(() => {
          if (child?.ctl === ctl) child = null;
        });
    };
    const off = onAgentRun(start);
    ends.push(off, () => child?.ctl.abort());
  }
  return {
    has: (route) => open.includes(route),
    stop: () => {
      stopped = true;
      ending.abort();
      for (const end of ends) end();
    },
    look,
  };
}
