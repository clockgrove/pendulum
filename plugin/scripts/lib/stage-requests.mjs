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
//   (REQUEST_WATCH), printing a line for each request file that arrives; Pendulum wakes on that line. A reap of the
//   agent's processes kills it, so it lives while a harness run is under way, in that run's lane (watcherPlan, on
//   proc.mjs onAgentRun); requests only come from the agent's own runs. It ends when Pendulum closes its stdin.
// A directory that can no longer be heard (its watch failed, or the watcher could not start) gets a CLOSED_FILE, after
// which every request still there is refused, and a helper that finds the file after asking exits at once.
import { watch } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { backend } from "./backend.mjs";
import { putHelpers, putRequestFiles, requestFilesThere, sayRequestLine, takeRequests } from "./handoff.mjs";
import { log } from "./inputs.mjs";
import { agentReaping, agentRunLanes, asLane, exec, onAgentRun } from "./proc.mjs";

/** A request file's name: the helper's random id. */
const REQUEST_NAME = /^req-[0-9a-f]{16}$/;

/** The file laid in a request directory no listener hears any more: a helper that finds it does not wait. */
export const CLOSED_FILE = "closed";

/** The watcher's exit when a directory's watch cannot be set or fails: its directories cannot be heard. */
export const WATCH_FAILED = 3;

/**
 * The watcher run as the agent (a runner): one fs.watch per directory given, and `ready` once every watch is set (after
 * which Pendulum looks once, for a request made while no watcher ran); then a line `<index> <name>` for each request
 * file renamed into one that is still there (the helper writes it whole, then renames it; Pendulum's take removes it,
 * which is a rename too). It exits 0 when its stdin ends (Pendulum closed it) and WATCH_FAILED when a watch cannot be
 * set or fails. It writes nothing else.
 */
export const REQUEST_WATCH = String.raw`
const fs = require("fs"), path = require("path");
process.on("uncaughtException", () => process.exit(${WATCH_FAILED}));
const dirs = process.argv.slice(1);
const NAME = /^req-[0-9a-f]{16}$/;
dirs.forEach((d, i) => {
  const w = fs.watch(d, (ev, name) => {
    if (ev !== "rename") return;
    if (name && (!NAME.test(name) || !fs.existsSync(path.join(d, name)))) return;
    process.stdout.write(i + " " + (name || "-") + "\n");
  });
  w.on("error", () => process.exit(${WATCH_FAILED}));
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
process.stdout.write("ready\n");
`;

/** The most of the watcher's output Pendulum keeps: it reads it line by line as it comes (a line is under 30 bytes). */
const WATCH_OUT_BYTES = 64 * 1024;

/** How Pendulum reads, writes and answers in a request directory: in the agent's sandbox (handoff.mjs). */
export const REQUEST_IO = Object.freeze({ helpers: putHelpers, take: takeRequests, put: putRequestFiles, say: sayRequestLine, there: requestFilesThere });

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
 * What the runner's watcher does on an event (proc.mjs onAgentRun's, or its own end): {drop, start}. `drop`: the
 * watcher there is closed (its stdin ended); `start`: a lane to start one in, or null. `watcher`: null, or {lane,
 * dead}; `lanes`: the lanes with a harness run under way. One watcher lives while a run is under way, in a lane with a
 * run (a reap of another lane leaves it, a reap of its lane kills it); none lives with no run under way.
 * - {phase: "start", lane}: a run starts in `lane`; with no live watcher, one starts there.
 * - {phase: "reaped", covered}: a reap ended, kept to lane `covered` (null: every lane). A live watcher in a lane it
 *   did not cover, with a run there, stays; any other is dropped (it may outlive its unit's kill: its stdin ends it),
 *   and one starts in a lane with a run.
 * - {phase: "ended", ready, failed, reaped}: the watcher ended on its own. Before `ready`, or on a failed watch
 *   (`failed`), its directories cannot be heard (`close`); ended during a reap (`reaped`), the reap's event decides;
 *   else one starts again at once in a lane with a run.
 */
export function watcherPlan(event, watcher, lanes) {
  const prefer = (lane) => (lanes.includes(lane) ? lane : (lanes[0] ?? null));
  if (event.phase === "start") return { drop: false, start: watcher && !watcher.dead ? null : event.lane };
  if (event.phase === "ended") {
    if (!event.ready || event.failed) return { drop: false, start: null, close: true };
    return { drop: false, start: event.reaped ? null : prefer(watcher?.lane) };
  }
  const keep = watcher && !watcher.dead && event.covered !== null && event.covered !== watcher.lane && lanes.includes(watcher.lane);
  if (keep) return { drop: false, start: null };
  return { drop: !!watcher, start: prefer(watcher?.lane) };
}

/**
 * The stage's one listener for its request directories. `routes`: each {dir, helper: {name, text}, serve, what}; its
 * helper is laid first, and a route whose helper cannot be laid, or whose directory cannot be watched, is left out
 * (logged). Requests of one route are served one at a time, each name once, by `serve(name, text, {answer, put,
 * there, signal})`: `answer(id, line)` writes a line into the helper's answer pipe, `put(files)` writes files there
 * whole ({name: {text, mode?}}), `there(names)` gives those still there as regular files, `signal` aborts at stop(). A
 * request whose serving throws is refused. `what` names the route's requests in the log. Returns null when no route is
 * open, else {has(route), stop(), look()} (look: read every route now; tests).
 */
export async function openStageRequests({ env, routes, io = REQUEST_IO }) {
  if (!routes.length) return null;
  const errors = await io.helpers(routes, env).catch((e) => routes.map(() => String(e?.message || e)));
  const open = routes.filter((r, i) => {
    if (errors[i]) log(`${r.what}: the helper could not be laid (${errors[i].slice(0, 160)}); the agent cannot ask for them`);
    return !errors[i];
  });
  if (!open.length) return null;
  // stop() ends a request in flight (its `signal`).
  const ending = new AbortController();
  let stopped = false;
  const lanes = open.map((route) => {
    const put = (files) => io.put(route.dir, files, env);
    const there = (names) => io.there(route.dir, names, env);
    const answer = (id, line) =>
      io.say(route.dir, `ans-${id}`, line, env).then(
        (r) => r?.gone && log(`${route.what} ${id}: no helper reads the answer (${r.gone})`),
        // The helper then waits until its run ends (the reap after it): nothing else can reach it.
        (e) => log(`${route.what} ${id}: answer not written (${String(e?.message || e).slice(0, 120)})`),
      );
    const served = new Set();
    let closed = false;
    const one = async (name, text) => {
      if (served.has(name)) return;
      served.add(name);
      const id = name.slice("req-".length);
      if (closed) return void (await answer(id, "refused Pendulum no longer hears requests in this stage"));
      try {
        await route.serve(name, text, { answer, put, there, signal: ending.signal });
      } catch (e) {
        log(`${route.what} ${id}: ${String(e?.message || e).slice(0, 160)}`);
        await answer(id, "refused Pendulum could not serve this request");
      }
    };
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
              for (const [name, text] of got) if (!stopped) await one(name, text);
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
    // No longer heard: the closed file first, then every request already there refused (a helper that asked before the
    // file was laid has its request taken here; one that asks after finds the file).
    const close = async (why) => {
      if (closed) return;
      closed = true;
      log(`${route.what}: no longer heard (${why}); requests are refused`);
      await put({ [CLOSED_FILE]: { text: `${why}\n` } }).catch((e) => log(`${route.what}: ${CLOSED_FILE} not laid (${String(e?.message || e).slice(0, 120)})`));
      await drain();
    };
    return { route, drain, close };
  });
  const look = () => Promise.all(lanes.map((l) => l.drain()));
  const ends = [];
  const host = (await Promise.all(open.map((r) => hostSees(r.dir)))).every((s) => s !== null);
  let heard = lanes;
  if (host) {
    // Pendulum can list every directory: it watches them itself, and reads only once it sees a request there.
    heard = [];
    for (const l of lanes) {
      let w;
      const check = () => hostSees(l.route.dir).then((seen) => seen !== false && l.drain());
      try {
        w = watch(l.route.dir, check);
      } catch (e) {
        await l.close(`its directory cannot be watched: ${e?.code || e?.message || e}`);
        continue;
      }
      w.on("error", (e) => l.close(`its directory's watch failed: ${e?.code || e?.message || e}`));
      ends.push(() => w.close());
      heard.push(l);
      check();
    }
    if (!heard.length) return null;
  } else {
    // A watcher in the agent's sandbox, kept by watcherPlan: {lane, dead, input, ctl} or null.
    let watcher = null;
    const drop = () => {
      if (!watcher) return;
      watcher.input.end();
      watcher.ctl.abort();
      watcher = null;
    };
    const closeAll = (why) => Promise.all(lanes.map((l) => l.close(why)));
    const apply = (plan) => {
      if (plan.close) return void closeAll("the request watcher could not watch the directories");
      if (plan.drop) drop();
      if (plan.start !== null && !stopped) asLane(plan.start, () => start(plan.start));
    };
    const start = (lane) => {
      if (watcher && !watcher.dead) return;
      const input = new PassThrough();
      const ctl = new AbortController();
      const me = { lane, dead: false, input, ctl, ready: false };
      watcher = me;
      const [cmd, args] = backend(env).sandbox.command([process.execPath, "-e", REQUEST_WATCH, ...open.map((r) => r.dir)], env);
      const onLine = (line) => {
        if (line === "ready") {
          me.ready = true;
          return void look();
        }
        lanes[Number(line.split(" ")[0])]?.drain();
      };
      exec(cmd, args, { env, input, onLine, maxBytes: WATCH_OUT_BYTES, signal: ctl.signal })
        .then(
          (r) => ({ failed: r.code === WATCH_FAILED }),
          (e) => {
            log(`request watcher could not start (${String(e?.message || e).slice(0, 120)})`);
            return { failed: true };
          },
        )
        .then(({ failed }) => {
          me.dead = true;
          // Dropped by Pendulum, replaced, or the stage stopped: nothing more to decide.
          if (watcher !== me || stopped) return;
          apply(watcherPlan({ phase: "ended", ready: me.ready, failed, reaped: agentReaping() }, me, agentRunLanes()));
        });
    };
    ends.push(
      onAgentRun((event) => apply(watcherPlan(event, watcher, agentRunLanes()))),
      drop,
    );
  }
  return {
    has: (route) => heard.some((l) => l.route === route),
    stop: () => {
      stopped = true;
      ending.abort();
      for (const end of ends) end();
    },
    look,
  };
}
