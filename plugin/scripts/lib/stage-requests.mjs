// The agent asks Pendulum for something its sandbox holds no credential for (#1074 Git LFS files, #1384 CI results):
// a helper Pendulum lays in a hand-off directory of the agent's writes one request file (`req-<16 hex>`) and waits;
// Pendulum, on its trusted side, reads the request through the agent's sandbox (handoff.mjs takeRequests), does the
// work with its own token, and writes the answer (`ans-<id>`, and any file it hands over) there the same way. No token
// reaches the agent, and every route works alike: the directory is the agent's own, written and read as the agent.
import { lstat, opendir } from "node:fs/promises";
import { putRequestFiles, takeRequests } from "./handoff.mjs";
import { log } from "./inputs.mjs";

/** A request file's name: the helper's random id. */
const REQUEST_NAME = /^req-[0-9a-f]{16}$/;

/** How often a request is looked for: by name from Pendulum's side where it can list the directory, else through the sandbox. */
export const REQUEST_LISTEN_MS = Object.freeze({ host: 1_000, sandbox: 10_000 });

/**
 * A stage's listener on one request directory (`dir`): lays `helper` ({name, text}), then looks for requests until
 * `stop()`. Where Pendulum's own process can list the directory (local mode: the agent's temp folder is readable), it
 * looks by name every second and reads through the sandbox only when a request is there; else (a runner, where the
 * agent's folder is closed to Pendulum's user) it reads through the sandbox every ten seconds. Requests are served one
 * at a time by `serve(name, text, {answer, put, signal})`: `answer(id, line)` writes the answer file's line, `put(files)`
 * writes files there whole ({name: {text, mode?}}), `signal` aborts at stop(). `what` names the requests in the log.
 */
export async function requestListener({ dir, env, helper, serve, what, io = { take: takeRequests, put: putRequestFiles }, listMs = REQUEST_LISTEN_MS }) {
  // stop() ends a request in flight (its `signal`).
  const ending = new AbortController();
  const put = (files) => io.put(dir, files, env);
  const answer = (id, line) => put({ [`ans-${id}`]: { text: `${line}\n` } }).catch((e) => log(`${what} ${id}: answer not written (${String(e?.message || e).slice(0, 120)})`));
  await put({ [helper.name]: { text: helper.text, mode: 0o755 } });
  // Whether a request file is there, from Pendulum's side: the directory itself, never a link the agent put in its
  // place (that would answer for a directory of Pendulum's choosing), listed without blocking and only up to the first
  // request; null when Pendulum's user cannot list it (a runner: read through the sandbox instead).
  const hostSees = async () => {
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
  };
  let host = (await hostSees()) !== null;
  let stopped = false;
  let timer = null;
  let busy = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const seen = host ? await hostSees() : true;
      if (seen === null) host = false;
      if (seen) for (const [name, text] of Object.entries(await io.take(dir, env))) if (!stopped) await serve(name, text, { answer, put, signal: ending.signal });
    } catch (e) {
      log(`${what}: ${String(e?.message || e).slice(0, 160)}`);
    } finally {
      busy = false;
      if (!stopped) schedule();
    }
  };
  const schedule = () => {
    timer = setTimeout(tick, host ? listMs.host : listMs.sandbox);
    timer.unref?.();
  };
  schedule();
  return {
    stop: () => {
      stopped = true;
      ending.abort();
      if (timer) clearTimeout(timer);
    },
    /** Look now (tests). */
    tick,
  };
}
