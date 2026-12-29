import { USAGE_LIMIT } from "./harness.mjs";
import { log, postedError } from "./inputs.mjs";
import { refusalExit } from "./local.mjs";
import { unreachable } from "./network.mjs";
import { outageExit, usageLimitExit } from "./session.mjs";

/** What a stage does with a failure its run let through. Returns whether to throw it again (a crash). */
export async function stageFailed(e, { stage, issue, local, records, deadlineAt, goOn, pause = null, notify, block, finish }) {
  // A harness start Pendulum refused (local mode: the clone's git): Blocked with a fixed reason, the detail in the log.
  const refused = refusalExit(e, { stage, issue });
  if (refused) {
    log(e.message.slice(0, 300));
    await block({ reason: refused.reason, key: refused.key, cause: "setup" }).catch((x) => log(`exit after refusal failed: ${x.message.slice(0, 120)}`));
    await finish("blocked", refused.reason);
    return false;
  }
  // The harness's usage limit, past what the stage waits for in place: paused locally until its reset, a
  // `provider-quota` Block elsewhere (session.mjs usageLimitExit).
  if (e?.code === USAGE_LIMIT) {
    await usageLimitExit(e, { local, records, finish, pause: pause ? await pause() : null, goOn, block: (reason, cause) => block({ reason, cause }) });
    return false;
  }
  // This machine's network or GitHub's rate limit (spent, or past the client's retries: github.mjs outlasted), not the
  // stage: paused locally, an External Block elsewhere
  // (session.mjs outageExit): `outage`, which mentions no one (the dispatcher relaunches the stage, and its own notice
  // mentions the person once that is used up), or `provider-quota`, which waits for the person it mentions.
  if (unreachable(e)) {
    await outageExit(e, { local, records, finish, deadlineAt, block: (reason, cause) => block({ reason, cause, notify: cause === "outage" ? null : notify, stage: "outage" }) });
    return false;
  }
  log(`${stage === "work" ? "worker" : "review"} crashed: ${e.message.slice(0, 300)}`);
  // A system error by its code and call alone: its message names a path on this machine (postedError).
  const reason = `${stage === "work" ? "worker" : "review"} crashed: ${postedError(e, { log: "the stage's log" }).slice(0, 200)}`;
  await block({ reason, cause: "pendulum", stage: "crash" }).catch((x) => log(`exit after crash failed: ${x.message.slice(0, 120)}`));
  await finish("blocked", reason);
  return true;
}
