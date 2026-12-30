import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { STAGE_WAIT, writeWhole } from "../stage-host.mjs";
import { primePendulumApp } from "./app-id.mjs";
import { backend } from "./backend.mjs";
import { githubNow, ReadCache, keepStageReads, labelScope, repoOf } from "./github.mjs";
import { USAGE_LIMIT, srtBack, stageLimits } from "./harness.mjs";
import { log, postedError } from "./inputs.mjs";
import { refusalExit, stageReadsFile } from "./local.mjs";
import { protectedPaths } from "./logic.mjs";
import { OUTAGE, isGithubOrigin, unreachable, waitOutages } from "./network.mjs";
import { SRT_GONE, onCommandActivity } from "./proc.mjs";
import { leaseOf, leaseVerdict, takeLease } from "./reconcile.mjs";
import { stageSealKey } from "./seal.mjs";
import { deadline, outageExit, usageLimitExit } from "./session.mjs";
import { drive } from "./steps.mjs";

/** The oldest request still waiting, only while no command or harness runs. */
export function stageWaits(show) {
  const open = new Set();
  let busy = false;
  let shown = null;
  const update = () => {
    const next = busy ? null : open.values().next().value ?? null;
    if (next === shown) return;
    shown = next;
    show(next);
  };
  return {
    activity(running) {
      busy = running;
      update();
    },
    onWait(wait) {
      if (!isGithubOrigin(wait.origin)) return;
      open.add(wait);
      update();
      return () => {
        open.delete(wait);
        update();
      };
    },
  };
}

function stageWaiting(local) {
  let report = null;
  const waits = stageWaits((wait) => {
    report?.(wait);
    if (!local || !process.env.PENDULUM_USAGE_DIR) return;
    const file = join(process.env.PENDULUM_USAGE_DIR, STAGE_WAIT);
    try {
      if (wait) writeWhole(file, JSON.stringify(wait));
      else rmSync(file, { force: true });
    } catch {
      // The tick can still name the stage.
    }
  });
  onCommandActivity(waits.activity);
  return { onWait: waits.onWait, watch: (progress) => (report = progress.wait) };
}

/** What both stages set up from their inputs before they read GitHub. */
export async function stageSetup(inputs, args, startedAt) {
  const repo = labelScope(repoOf(inputs.repo));
  const checkout = resolve(args.checkout || process.env.GITHUB_WORKSPACE || process.cwd());
  const deadlineAt = deadline(startedAt, inputs.timeoutMinutes);
  // This machine's network (lib/network.mjs): a GitHub call, a git command or a harness pass that cannot leave it waits
  // in place for its host to answer, up to PENDULUM_LOCAL_WAIT_MINUTES (fifteen by default) on the local route (then the stage ends paused, for serve to
  // resume) and up to the work's deadline elsewhere, where the dispatcher relaunches a stage the network ended. GitHub's
  // primary rate limit spent is the same wait, to its reset: one past that bound ends the stage at once (paused locally,
  // Blocked elsewhere).
  const local = backend().name === "local";
  // The stage's REST GETs are conditional (github.mjs keepStageReads, #1021): an unchanged page answers 304,
  // which the rate limit does not count. Locally the pages earlier stages on this machine read are its start.
  const reads = keepStageReads(new ReadCache({ keptMs: Infinity }), { file: local ? stageReadsFile(repo) : null });
  // The repository's usage-limit waits and, locally, the in-place bound (PENDULUM_LOCAL_WAIT_MINUTES).
  stageLimits(inputs, { local });
  const { onWait, watch } = stageWaiting(local);
  waitOutages({ onWait, until: (since) => (local ? Math.min(since + OUTAGE.stageWaitMs, deadlineAt) : deadlineAt), limited: () => deadlineAt });
  // Locally this stage writes as a person: Pendulum's App id (serve's read, or the local copy) lets it know the App's
  // own plan comment and records (app-id.mjs primePendulumApp). On Actions it writes as the App itself.
  if (local) await primePendulumApp(repo);
  // srt gone from the PATH mid-stage (a reinstall) is waited out within the same bound (harness.mjs srtBack).
  SRT_GONE.wait = srtBack;
  // The key that opens an earlier stage's sealed session (lib/seal.mjs): the one a sandbox stage's launcher handed over,
  // else derived from the App's private key.
  const sealKey = stageSealKey({ appPrivateKey: inputs.appPrivateKey, repoFull: repo.full });
  const protectedList = protectedPaths(inputs.protectedAdditions);
  return { repo, checkout, watch, sealKey, deadlineAt, local, reads, protectedList };
}

class LeaseLost extends Error {}

/** Only this stage's expired lease can be retaken. Even the stop check can outlast a live lease. */
export function* pushLeaseSteps(lease, who, now = githubNow) {
  for (;;) {
    const verdict = leaseVerdict(lease, who.holder);
    if (verdict !== "mine" && verdict !== "renew") return { lost: lease };
    yield { running: true };
    if (verdict === "mine" && now() < lease.expires) return { ok: true };
    const took = yield { take: who, recover: true };
    lease = took.lease ?? took.other;
  }
}

/** The outbox calls this before every send, retries included. */
export function stagePush({ repo, issue, token, progress, stage }, st, listComments, running) {
  return async () => {
    const comments = await listComments(repo, issue, { ...token, fresh: true });
    const steps = pushLeaseSteps(leaseOf(comments, issue, githubNow()), { ...st.leased, action: stage });
    const result = await drive(steps, (s) => s.running ? running?.() : takeLease(repo, issue, s.take, token, { recover: s.recover }));
    if (!result.ok) {
      progress.lost(result.lost);
      throw new LeaseLost(`the ${stage} stage could not confirm its lease before pushing`);
    }
  };
}

/** What a stage does with a failure its run let through. Returns whether to throw it again (a crash). */
export async function stageFailed(e, { st, stage, issue, local, records, deadlineAt, goOn, pause = null, notify, block, finish }) {
  if (e instanceof LeaseLost) {
    await st.stopLease();
    st.leased = null;
    await finish("skipped", e.message);
    return false;
  }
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
