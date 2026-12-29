// One GitHub REST call made synchronously, for a process that is stopping (proc.mjs atStop): the call runs in a worker
// thread while this thread waits on it, at most `ms`, so no other code of the process runs meanwhile.
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData } from "node:worker_threads";
import { GitHubError, rest, stopWriter, useStopWriter } from "./github.mjs";
import { redactSecrets } from "./inputs.mjs";

// The worker's progress, in its shared slot: nothing sent yet, the request on its way, an answer posted.
const IDLE = 0;
const SENDING = 1;
const DONE = 2;

/**
 * github.mjs `rest(path, {method, body, token})`, one try (no retry), waited on for at most `ms`. `token`: a string or
 * a getter (TokenKeeper's), read here. `body` has this process's held secrets redacted here (inputs.mjs holdSecrets):
 * the thread's own module state holds none. Never throws. Returns {ok: true, data}, or {ok: false, error, sent}: `sent`
 * is false only when the request certainly never reached GitHub (the thread or token failed before it, a connect-level
 * failure: github.mjs `unsent`) or GitHub answered with a refusal (4xx); true when it may have landed (a 5xx, no answer
 * before `ms`, a connection lost after sending).
 */
export function restSync(path, { method = "GET", body, token }, { ms = 5_000 } = {}) {
  const state = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  let worker;
  try {
    const data = { restSync: true, ...restSyncCall(path, { method, body, token }), state, port: port2 };
    // No node options of this process (`--input-type=module -e` would keep the thread from loading this file).
    worker = new Worker(new URL(import.meta.url), { workerData: data, transferList: [port2], execArgv: [], stdout: true, stderr: true });
  } catch (e) {
    port1.close();
    return { ok: false, error: String(e?.message || e).slice(0, 200), sent: false };
  }
  worker.unref();
  const end = Date.now() + ms;
  for (let v = Atomics.load(state, 0); v !== DONE && Date.now() < end; v = Atomics.load(state, 0)) Atomics.wait(state, 0, v, end - Date.now());
  const last = Atomics.load(state, 0);
  const got = last === DONE ? (receiveMessageOnPort(port1)?.message ?? null) : null;
  void worker.terminate();
  port1.close();
  if (got) {
    if (got.app) useStopWriter(got.app);
    return got.answer;
  }
  return { ok: false, error: last === DONE ? "the call ended with no answer" : `no answer in ${ms} ms`, sent: last !== IDLE };
}

/**
 * The request restSync's thread makes: `token` read now (a getter's, TokenKeeper's; one that throws throws here), `body`
 * with this process's held secrets redacted (inputs.mjs holdSecrets: the thread's own module state holds none), and
 * rest's options for one try: a deadline that is already here leaves rest no wait to retry in, so the answer says what
 * this request did.
 */
export function restSyncCall(path, { method = "GET", body, token }) {
  const t = typeof token === "function" ? token() : token;
  return { path, method, app: stopWriter(path, method, t), body: body === undefined ? undefined : redactSecrets(body), token: t || undefined, deadlineAt: Date.now(), noRateWait: true };
}

/**
 * Whether a failed request may have landed: it was on its way (`sending`) and GitHub neither refused it (a 4xx) nor
 * did it certainly never leave this machine (`unsent`); `fromGitHub`, whether `e` is github.mjs's GitHubError.
 */
export const mayHaveLanded = (e, sending, fromGitHub) => {
  const status = Number(e?.status) || 0;
  const refused = status > 0 && status < 500;
  return sending && !(fromGitHub && (e.unsent === true || refused));
};

if (!isMainThread && workerData?.restSync) {
  const { path, method, body, token, deadlineAt, noRateWait, state, port, app } = workerData;
  let answer;
  try {
    if (app) {
      const { AppReader } = await import("./app-reads.mjs");
      useStopWriter(app, new AppReader({ repo: app.repo, login: () => token, notice: async () => app.writer }));
    }
    Atomics.store(state, 0, SENDING);
    Atomics.notify(state, 0);
    // One try (restSyncCall).
    answer = { ok: true, data: await rest(path, { method, body, token, deadlineAt, noRateWait }) };
  } catch (e) {
    const sent = mayHaveLanded(e, Atomics.load(state, 0) === SENDING, e instanceof GitHubError);
    answer = { ok: false, error: String(e?.message || e).slice(0, 200), sent };
  }
  port.postMessage({ answer, app });
  Atomics.store(state, 0, DONE);
  Atomics.notify(state, 0);
}
