import "./temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { RETRY, answerError, createAgain, goneOnRetry, landedReview, transportError, withRetry } from "../scripts/lib/github.mjs";
import { NetworkDown, OUTAGE, RATE_LIMIT_SPENT, causeCode, networkBack, proxyFailureCode, quotaKey, resetNetwork, stopWaiting, tunnelCode, unreachable, unreachableCode, waitOutages } from "../scripts/lib/network.mjs";
import { answerFreshAfter, crashed, diedRetry, exitRecord, harnessAsker, outageExit, runnerToolsEnd } from "../scripts/lib/session.mjs";
import { CUT_OFF_BASIS, decideExit } from "../scripts/lib/logic.mjs";
import { reviewRerun } from "../scripts/lib/handoff.mjs";
import { foundationReview } from "../scripts/review.mjs";
import { cutOffStands, parseUsage } from "../scripts/lib/usage.mjs";
import { LOST_PASS_PROMPT, runHarness } from "../scripts/lib/harness.mjs";

// #228: a request or a harness pass that cannot leave this machine waits for the network in place, one probe loop and
// two log lines for all its callers; past the stage's limit it ends the stage (paused locally, an `outage` Block
// elsewhere), never a crash. GitHub answering anything, a 5xx included, is not this. GitHub's answers are plain values
// here (answerError, transportError), driven through the client's retry (withRetry).

const fixtures = join(import.meta.dirname, "fixtures");
const ORIGIN = "https://api.github.test";
const dns = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.github.test"), { code: "EAI_AGAIN" }) });
/** A request to `what` that could not leave this machine (DNS), as the client reads it. */
const lostTry = (what) => transportError(what, dns());

/**
 * Both clocks faked (the client's retries, the outage's probes): waits pass at once and move `now`. `probe(origin)` is
 * the probe's answer (null: the host answered, else its code); every probe is in `probes`. Log lines are in `lines`.
 */
async function offline(probe, fn) {
  const saved = { retry: { sleep: RETRY.sleep, now: RETRY.now, random: RETRY.random }, outage: { sleep: OUTAGE.sleep, now: OUTAGE.now, probe: OUTAGE.probe } };
  let t = Date.parse("2026-11-14T08:47:00Z");
  const sleep = async (ms) => {
    t += ms;
  };
  const probes = [];
  Object.assign(RETRY, { sleep, now: () => t, random: () => 0.5 });
  Object.assign(OUTAGE, { sleep, now: () => t, probe: async (origin) => (probes.push(origin), probe(origin, probes)) });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...more) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...more));
  try {
    return await fn({ probes, lines, now: () => t });
  } finally {
    process.stdout.write = write;
    resetNetwork();
    Object.assign(RETRY, saved.retry);
    Object.assign(OUTAGE, saved.outage);
  }
}

const netLines = (lines) => lines.filter((l) => /\[pendulum\] network: /.test(l));
const retryLines = (lines) => lines.filter((l) => /\[pendulum\] GitHub /.test(l));

test("rest: calls that cannot leave this machine wait for one probe loop, then go again; one line lost, one back, no retry lines", async () => {
  await offline(
    (origin, probes) => (probes.length < 4 ? "EAI_AGAIN" : null),
    async ({ probes, lines }) => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      let sent = 0;
      // Five callers at once (the work, the heartbeat, the progress poll, the watch...): one probe loop for all.
      const call = (n) =>
        withRetry(`GET repos/o/r/issues/${n}`, async () => {
          sent += 1;
          if (probes.length < 4) throw lostTry(`GET repos/o/r/issues/${n}`);
          return { number: n };
        }, async () => true, { origin: ORIGIN });
      const got = await Promise.all([1, 2, 3, 4, 5].map(call));
      assert.deepEqual(got.map((g) => g.number), [1, 2, 3, 4, 5]);
      assert.equal(probes.length, 4, "one probe at a time, until it answers");
      assert.equal(sent, 10, "each call: the try that never left, then one after the network is back");
      const net = netLines(lines);
      assert.equal(net.length, 2, net.join(""));
      assert.match(net[0], /network: api\.github\.test is unreachable from this machine \(EAI_AGAIN\); waiting for it to answer again, for up to 15 min/);
      assert.match(net[1], /network: api\.github\.test answers again after 1 min \(unreachable since Nov 14, 8:47:00 AM UTC\)/);
      assert.deepEqual(retryLines(lines), [], "no retry lines for a network that is down");
    },
  );
});

test("rest: a call whose own request is the first to find the host unreachable ends with its caller's stopSignal, though the network stays down (#626)", async () => {
  await offline(
    () => "EAI_AGAIN",
    async () => {
      waitOutages();
      // The network stays down: a probe's wait ends only when the process stops waiting.
      let lost;
      const waiting = new Promise((r) => (lost = r));
      OUTAGE.sleep = (ms, s) => (lost(), new Promise((r) => s?.addEventListener("abort", r, { once: true })));
      const stop = new AbortController();
      const what = "POST repos/o/r/issues/7/comments";
      const call = withRetry(what, async () => {
        throw lostTry(what);
      }, createAgain(null), { origin: ORIGIN, signal: stop.signal });
      await waiting;
      stop.abort();
      stopWaiting();
      await assert.rejects(call, { name: "AbortError" });
    },
  );
});

test("rest: a create that never left this machine is sent once more after the network is back, and only once", async () => {
  // Down for over two minutes: longer than the client's own retries (90 s) would wait.
  await offline(
    (origin, probes) => (probes.length < 5 ? "EAI_AGAIN" : null),
    async ({ probes, now }) => {
      const start = now();
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      let posts = 0;
      const what = "POST repos/o/r/issues/7/comments";
      const made = await withRetry(what, async () => {
        posts += 1;
        if (probes.length < 5) throw lostTry(what);
        return { id: 9 };
      }, createAgain(null), { origin: ORIGIN });
      assert.deepEqual(made, { id: 9 });
      assert.equal(posts, 2, "the try that never left, then one");
      assert.ok(now() - start > RETRY.maxWaitMs);
    },
  );
});

test("rest: past the stage's limit the wait ends with NetworkDown (offline, its host, code and since), and later requests fail at once", async () => {
  await offline(
    () => "EAI_AGAIN",
    async ({ probes, lines, now }) => {
      const start = now();
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const e = await withRetry("GET repos/o/r/pulls/122", async () => {
        throw lostTry("GET repos/o/r/pulls/122");
      }, async () => true, { origin: ORIGIN }).then(() => assert.fail("answered"), (x) => x);
      assert.ok(e instanceof NetworkDown);
      assert.equal(unreachable(e), true);
      assert.deepEqual({ code: e.code, origin: e.origin, since: e.since, transport: e.transport, status: e.status }, { code: "EAI_AGAIN", origin: ORIGIN, since: start, transport: true, status: 0 });
      assert.equal(now() - start, OUTAGE.stageWaitMs, "it waited the whole limit, no longer");
      assert.ok(probes.length <= 20, "probes back off to one a minute");
      assert.match(netLines(lines).at(-1), /still unreachable after 15 min .*; no longer waiting/);
      // Past its limit the stage waits no more: what it still writes (its exit) is one try, failing at once...
      let sent = 0;
      const what = "POST repos/o/r/issues/7/comments";
      // ...as the outage it gave up on: its host and its first loss, whoever swallowed the wait's own error.
      await assert.rejects(withRetry(what, async () => {
        sent += 1;
        throw lostTry(what);
      }, createAgain(null), { origin: ORIGIN }), (x) => x instanceof NetworkDown && x.since === start && x.origin === ORIGIN);
      assert.equal(sent, 1, "no retries once the stage stopped waiting");
    },
  );
});

test("outageExit: locally the stage ends paused with the outage and writes nothing to GitHub; elsewhere it Blocks naming the host and since when", async () => {
  const e = new NetworkDown({ origin: "https://api.github.test", code: "EAI_AGAIN", since: Date.parse("2026-11-14T08:47:00Z") });
  for (const local of [true, false]) {
    const ends = [];
    const blocks = [];
    const records = [{ usd: 1.5 }];
    try {
      await outageExit(e, { local, records, finish: async (...a) => ends.push(a), block: async (r) => blocks.push(r) });
    } finally {
      resetNetwork();
    }
    assert.equal(ends.length, 1);
    const [exit, reason, outage] = ends[0];
    assert.deepEqual(outage, { host: "api.github.test", code: "EAI_AGAIN", since: "2026-11-14T08:47:00.000Z", origin: "https://api.github.test" });
    assert.match(reason, /^this machine could not reach api\.github\.test \(EAI_AGAIN\) from Nov 14, 8:47:00 AM UTC/);
    assert.deepEqual(records, [{ usd: 1.5 }], "no pass ran here: the caller's records stand");
    if (local) {
      assert.equal(exit, "paused");
      assert.deepEqual(blocks, [], "nothing written to GitHub");
    } else {
      assert.equal(exit, "blocked");
      assert.equal(blocks.length, 1);
      assert.match(blocks[0], /could not reach api\.github\.test \(EAI_AGAIN\) from Nov 14, 8:47:00 AM UTC.*the stage waited for the network until its time ran out/);
    }
  }
  // GitHub's core rate limit spent past the stage's wait: paused with the reset, which serve resumes it after.
  const since = Date.parse("2026-11-14T08:47:00Z");
  const spent = new NetworkDown({ origin: ORIGIN, code: RATE_LIMIT_SPENT, since, resetAt: since + 20 * 60_000, key: quotaKey(`${ORIGIN}/repos`, "t") });
  const ends = [];
  try {
    await outageExit(spent, { local: true, records: [], finish: async (...a) => ends.push(a), block: async () => assert.fail("nothing written to GitHub") });
  } finally {
    resetNetwork();
  }
  const [exit, reason, outage] = ends[0];
  assert.equal(exit, "paused");
  assert.match(reason, /^GitHub's core API rate limit on api\.github\.test is spent until Nov 14, 9:07:00 AM UTC/);
  assert.deepEqual({ code: outage.code, reset: outage.reset, quota: outage.quota }, { code: RATE_LIMIT_SPENT, reset: "2026-11-14T09:07:00.000Z", quota: "core" });
});

// A Codex run whose turn failed on its provider failing, as a JSON error body with no status and the type
// `server_error` (its turn.failed message): the structure usage.mjs outageError reads. With a status it would be the
// provider busy instead (providerBusy).
const SERVER_DOWN = JSON.stringify({ type: "turn.failed", error: { message: JSON.stringify({ type: "error", error: { type: "server_error", code: null, message: "Service Unavailable" } }) } });
const LOST_RUN = `{"type":"thread.started","thread_id":"00000000-0000-0000-0000-0000000000a1"}\n{"type":"turn.started"}\n${SERVER_DOWN}\n`;
// A run that did a turn's work (its usage reported) before its provider failed.
const SPENT_RUN = `{"type":"thread.started","thread_id":"00000000-0000-0000-0000-0000000000a1"}\n{"type":"turn.started"}\n{"type":"turn.completed","usage":{"input_tokens":16151,"cached_input_tokens":12288,"cache_write_input_tokens":0,"output_tokens":5,"reasoning_output_tokens":0}}\n{"type":"turn.started"}\n${SERVER_DOWN}\n`;

/** A fake codex: its first `fail` runs print `lost` and exit 1, every later one completes; argv logged. */
function fakeCodex({ fail = 1, lost = LOST_RUN } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "pendulum-codex-outage-"));
  const log = join(bin, "calls.jsonl");
  writeFileSync(join(bin, "lost.jsonl"), lost);
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const n = fs.existsSync(${JSON.stringify(log)}) ? fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length : 0;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt }) + "\\n");
if (n < ${fail}) { process.stdout.write(fs.readFileSync(${JSON.stringify(join(bin, "lost.jsonl"))}, "utf8")); process.exit(1); }
process.stdout.write(fs.readFileSync(${JSON.stringify(join(fixtures, "codex-0.167-thread.jsonl"))}, "utf8"));
`, { mode: 0o755 });
  const calls = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { bin, calls };
}

test("runHarness: a pass this machine's network cut off is no death: once the provider answers it runs again from its session, its runs joined", async () => {
  const { bin, calls } = fakeCodex();
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  let probes = 0;
  try {
    await offline(
      (origin) => (origin === "https://chatgpt.com" && ++probes < 3 ? "EAI_AGAIN" : null),
      async ({ lines }) => {
        waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
        const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "the task", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "work-1" });
        const c = calls();
        assert.equal(c.length, 2, "the cut-off pass, then its run after the network came back");
        assert.ok(c[1].args.includes("resume") && c[1].args.includes("00000000-0000-0000-0000-0000000000a1"), c[1].args.join(" "));
        assert.match(c[1].prompt, new RegExp(LOST_PASS_PROMPT.slice(0, 40)));
        assert.equal(rec.ok, true);
        assert.equal(crashed(rec), false);
        assert.equal(rec.lostToOutage, 1);
        assert.equal(rec.tokens.input, 16151, "both runs' tokens (the cut-off run reported none)");
        assert.equal(netLines(lines).length, 2);
      },
    );
  } finally {
    process.env.PATH = saved;
  }
});

test("runHarness: a pass that fails on its own after each outage runs again at most twice", async () => {
  const { bin, calls } = fakeCodex({ fail: Infinity });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  let probes = 0;
  try {
    await offline(
      // The provider fails every other probe: each failed run finds it down, then it answers.
      (origin) => (origin === "https://chatgpt.com" && ++probes % 2 === 1 ? "EAI_AGAIN" : null),
      async () => {
        waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
        const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "the task", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "work-1" });
        assert.equal(calls().length, 1 + OUTAGE.passReruns, "the first run and two more, then its failure stands");
        assert.equal(rec.ok, false);
        assert.equal(rec.lostToOutage, OUTAGE.passReruns);
      },
    );
  } finally {
    process.env.PATH = saved;
  }
});

// A Codex run that gave up on a request it was retrying (usage.mjs codexGaveUp): its last events as recorded.
const GAVE_UP_RUN = [
  { type: "thread.started", thread_id: "00000000-0000-0000-0000-0000000000a1" },
  { type: "turn.started" },
  { type: "error", message: "Reconnecting... 5/5 (stream disconnected before completion: Request blocked.)" },
  { type: "error", message: "stream disconnected before completion: Request blocked." },
  { type: "turn.failed", error: { message: "stream disconnected before completion: Request blocked." } },
].map((e) => `${JSON.stringify(e)}\n`).join("");

test("#1108: a Codex pass that gave up retrying its request runs again from its session though its provider answers; still cut off, it Blocks as an outage", async () => {
  const run = async (fail) => {
    const { bin, calls } = fakeCodex({ fail, lost: GAVE_UP_RUN });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      // The provider answers every probe: nothing this process can see is down.
      return await offline(
        () => null,
        async () => {
          waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
          const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "the task", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "work-1" });
          return { rec, calls: calls() };
        },
      );
    } finally {
      process.env.PATH = saved;
    }
  };
  const once = await run(1);
  assert.deepEqual([once.calls.length, once.rec.ok, once.rec.lostToOutage], [2, true, 1]);
  assert.ok(once.calls[1].args.includes("resume") && once.calls[1].args.includes("00000000-0000-0000-0000-0000000000a1"), once.calls[1].args.join(" "));
  assert.equal(once.calls[1].prompt.trim(), LOST_PASS_PROMPT);
  const every = await run(Infinity);
  assert.deepEqual([every.calls.length, every.rec.ok, every.rec.lostToOutage], [1 + OUTAGE.passReruns, false, OUTAGE.passReruns]);
  const stop = decideExit({ harness: every.rec, pr: { exists: true, draft: false, body: "" }, commits: 1 });
  assert.deepEqual([stop.exit, stop.cause], ["blocked", "outage"]);
});

test("#1114: a pass still cut off after its reruns is run again by no other path: the death retry, the answer pass's fresh run, the reviewer's rerun, the exit record's ask", async () => {
  const { bin, calls } = fakeCodex({ fail: Infinity, lost: GAVE_UP_RUN });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    await offline(
      () => null,
      async () => {
        waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
        const env = { HOME: process.env.HOME, PATH: process.env.PATH };
        const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "the task", maxUsd: 0, cwd: bin, env, timeoutMs: 60_000, label: "work-1" });
        assert.equal(calls().length, 1 + OUTAGE.passReruns);
        assert.equal(cutOffStands(rec), true);
        // The work loop's death retry and the answer pass's fresh run after a failed resume.
        assert.deepEqual([crashed(rec), diedRetry(rec), answerFreshAfter("a-session", rec)], [true, false, false]);
        // The reviewer's rerun, and the foundation pass's.
        assert.equal(reviewRerun({ missed: true, rec, retryTimeout: 10 * 60_000 }), false);
        let runs = 0;
        const found = await foundationReview({ model: "m", run: async () => (runs++, rec), over: () => false, timeout: () => 60_000 });
        assert.deepEqual([runs, found.stop], [1, "missed"]);
        // The exit record's ask, resumed in the cut-off pass's session: not run, and its Block is the provider's.
        const session = { id: "00000000-0000-0000-0000-0000000000a1", canResume: true };
        const asked = await exitRecord({ text: undefined, harness: "codex", model: "gpt-6.1-sol", session, cwd: bin, env, eventsFile: null, deadlineAt: Date.now() + 60 * 60_000, maxUsd: 0, after: rec });
        assert.deepEqual([asked.usage.length, asked.basis, calls().length], [0, CUT_OFF_BASIS, 1 + OUTAGE.passReruns]);
        const stop = decideExit({ harness: { ...rec, ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, record: asked.record, recordBasis: asked.basis });
        assert.deepEqual([stop.exit, stop.cause], ["blocked", "outage"]);
        // The plan ledger's re-ask through the same asker.
        const asker = harnessAsker({ harness: "codex", model: "gpt-6.1-sol", session, cwd: bin, env, eventsFile: null, deadlineAt: Date.now() + 60 * 60_000, maxUsd: 0, after: rec });
        assert.equal((await asker.ask("fix the plan", "plan-fix")).refused, "outage");
        assert.equal(calls().length, 1 + OUTAGE.passReruns);
      },
    );
  } finally {
    process.env.PATH = saved;
  }
});

test("runHarness: a cut-off run that leaves no budget for another counts its spend once", async () => {
  const { bin, calls } = fakeCodex({ lost: SPENT_RUN });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  let probes = 0;
  try {
    await offline(
      (origin) => (origin === "https://chatgpt.com" && ++probes < 2 ? "EAI_AGAIN" : null),
      async () => {
        waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
        const one = parseUsage("codex", SPENT_RUN, "gpt-6.1-sol", 1);
        assert.ok(one.usd > 0);
        const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "the task", maxUsd: one.usd / 2, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "work-1" });
        assert.equal(calls().length, 1, "no budget left to run it again");
        assert.equal(rec.budgetExceeded, true);
        assert.equal(rec.usd, one.usd, "the run's dollars once");
        assert.equal(rec.tokens.input, one.tokens.input, "its tokens once");
      },
    );
  } finally {
    process.env.PATH = saved;
  }
});

// --- #337: a Block that came from an outage, and a run the outage cut off, end the stage on the outage. ---

// Looked up at run time, so each test names what it needs.
const sessionLib = await import("../scripts/lib/session.mjs");

const thrown = (fn) => {
  try {
    fn();
  } catch (x) {
    return x;
  }
  return null;
};

test("#337: the worker's split record, its write failed on the outage, ends the stage paused on that outage, not a pendulum Block", async () => {
  // The record's write is the first request that cannot leave, and GitHub stays lost past the stage's wait.
  const lostAt = Date.parse("2026-11-14T08:47:00Z");
  const down = new NetworkDown({ origin: ORIGIN, code: "EAI_AGAIN", since: lostAt });
  const decision = { exit: "delivered", reason: "" };
  // The worker's step, as worker.mjs runs it.
  await sessionLib.exitStep(decision, "the split record could not be written", async () => {
    throw down;
  });
  assert.equal(decision.exit, "blocked");
  assert.equal(decision.cause, "pendulum");
  assert.match(decision.reason, /^the split record could not be written: api\.github\.test unreachable from this machine/);
  const end = thrown(() => sessionLib.outageFirst(decision));
  assert.equal(end, down);
  const ends = [];
  const blocks = [];
  try {
    await outageExit(end, { local: true, records: [], finish: async (...a) => ends.push(a), block: async (r) => blocks.push(r) });
  } finally {
    resetNetwork();
  }
  assert.equal(ends[0][0], "paused");
  assert.equal(ends[0][2].since, new Date(lostAt).toISOString(), "named from its first loss");
  assert.deepEqual(blocks, [], "nothing written to GitHub");
});

// --- #353: GitHub answering 5xx past the client's retries is an outage of GitHub, not a crash. ---

test("#353: a label write GitHub answers 500 on every try ends the stage on GitHub's outage (paused locally, an outage Block elsewhere); a 422 stays a pendulum Block", async () => {
  await offline(
    () => assert.fail("no probe: GitHub answered"),
    async ({ now }) => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const first = now();
      const what = "POST repos/o/r/issues/70/labels";
      let sent = 0;
      const decision = { exit: "delivered", reason: "" };
      await sessionLib.exitStep(decision, "the review label could not be applied", () =>
        withRetry(what, async () => {
          sent += 1;
          throw answerError(what, 500, new Headers(), '{"message":"Server Error"}');
        }, async () => true, { origin: ORIGIN }),
      );
      assert.equal(sent, RETRY.tries, "every try sent");
      assert.equal(decision.exit, "blocked");
      const end = thrown(() => sessionLib.outageFirst(decision));
      assert.ok(end && unreachable(end), String(end));
      assert.deepEqual({ status: end.status, origin: end.origin, code: end.code, since: end.since, endpoint: end.endpoint }, { status: 500, origin: ORIGIN, code: "HTTP 500", since: first, endpoint: what });
      const ends = [];
      const blocks = [];
      await outageExit(end, { local: true, records: [], finish: async (...a) => ends.push(a), block: async (...a) => blocks.push(a) });
      assert.equal(ends[0][0], "paused");
      assert.match(ends[0][1], /^api\.github\.test answered HTTP 500 to every try of POST repos\/o\/r\/issues\/70\/labels from Nov 14, 8:47:00 AM UTC/);
      assert.deepEqual(ends[0][2], { host: "api.github.test", code: "HTTP 500", since: new Date(first).toISOString(), origin: ORIGIN, endpoint: what });
      assert.deepEqual(blocks, [], "nothing written to GitHub");
      await outageExit(end, { local: false, records: [], finish: async (...a) => ends.push(a), block: async (...a) => blocks.push(a) });
      assert.equal(ends[1][0], "blocked");
      assert.equal(blocks[0][1], "outage", "an External outage Block, which the dispatcher relaunches");
      assert.match(blocks[0][0], /answered HTTP 500 to every try .*; the stage ended on it\. /);
      // A refusal is GitHub's answer to the request itself: no retry, no outage, the Block stands.
      const refused = { exit: "delivered", reason: "" };
      const label = "POST repos/o/r/issues/71/labels";
      await sessionLib.exitStep(refused, "the review label could not be applied", () =>
        withRetry(label, async () => {
          throw answerError(label, 422, new Headers(), '{"message":"Validation Failed"}');
        }, async () => true, { origin: ORIGIN }),
      );
      assert.equal(refused.exit, "blocked");
      assert.equal(refused.outage, null);
      assert.equal(thrown(() => sessionLib.outageFirst(refused)), null);
    },
  );
});

// --- #1338: a connection cut mid-request, or a create GitHub answered 5xx, past the retries is an outage, not a crash. ---

/** A request to `what` whose connection was cut mid-way (undici's `fetch failed` with its cause's `code`), as the client reads it. */
const cutTry = (what, code) => transportError(what, Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("other side closed"), { code }) }));

test("#1338: a read whose connection is reset on every try, GitHub answering a probe between, ends the stage paused on GitHub's outage, not a crash", async () => {
  await offline(
    () => null,
    async ({ probes, now }) => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const first = now();
      const what = "GET repos/o/r/pulls/1496";
      let sent = 0;
      const e = await withRetry(what, async () => {
        sent += 1;
        throw cutTry(what, "ECONNRESET");
      }, async () => true, { origin: ORIGIN }).then(() => assert.fail("answered"), (x) => x);
      assert.equal(sent, RETRY.tries, "a try each, the host answering");
      assert.equal(probes.length, RETRY.tries, "each cut asks whether the host answers");
      assert.ok(unreachable(e), String(e));
      assert.deepEqual({ origin: e.origin, code: e.code, since: e.since, endpoint: e.endpoint }, { origin: ORIGIN, code: "ECONNRESET", since: first, endpoint: what });
      const ends = [];
      await outageExit(e, { local: true, records: [], finish: async (...a) => ends.push(a), block: async () => assert.fail("nothing written to GitHub") });
      assert.equal(ends[0][0], "paused");
      // GitHub answered each probe: the pause says so, with the error a crash would have posted, for serve's count.
      assert.deepEqual(ends[0][2], { host: "api.github.test", code: "ECONNRESET", since: new Date(first).toISOString(), origin: ORIGIN, endpoint: what, answered: true, said: e.message });
    },
  );
});

test("#1338: a create cut mid-request while its host does not answer waits for the host, then is looked for before it goes again", async () => {
  await offline(
    (origin, probes) => (probes.length < 4 ? "ENETUNREACH" : null),
    async ({ probes, lines }) => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const what = "POST repos/o/r/issues/7/comments";
      let sent = 0;
      let looked = 0;
      const made = await withRetry(what, async () => {
        sent += 1;
        if (probes.length < 4) throw cutTry(what, "UND_ERR_SOCKET");
        return { id: 9 };
      }, createAgain(async () => (looked += 1, null)), { origin: ORIGIN });
      assert.deepEqual(made, { id: 9 });
      assert.deepEqual([sent, looked], [2, 1], "the cut try, one look for it once the host answers, then one more");
      assert.equal(netLines(lines).length, 2, "one line lost, one back");
      assert.deepEqual(retryLines(lines), [], "the wait for the host is no try");
    },
  );
});

test("#1338: a review GitHub answers 500 is looked for before it goes again: found, it is not posted twice; never answered, it is GitHub's outage", async () => {
  await offline(
    () => assert.fail("no probe: GitHub answered"),
    async ({ now }) => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const what = "POST repos/o/r/pulls/1495/reviews";
      const body = "<!-- pendulum:1471:review -->\nTwo findings.";
      const from = now();
      const at = (ms) => new Date(ms).toISOString();
      // An identical review on an earlier head, and one older than this post: neither is this post.
      const older = [{ id: 1, body, commit_id: "a".repeat(40), submitted_at: at(from + 1000) }, { id: 2, body, commit_id: "b".repeat(40), submitted_at: at(from - 60_000) }];
      const mine = { id: 3, body, commit_id: "b".repeat(40), submitted_at: at(from + 1000) };
      const landed = (list) => createAgain(async () => landedReview(list, { body, commitId: "b".repeat(40), from }));
      const fail = () => {
        throw answerError(what, 500, new Headers(), '{"message":"Server Error"}');
      };
      let sent = 0;
      const found = await withRetry(what, async () => (sent += 1, fail()), landed([...older, mine]), { origin: ORIGIN });
      assert.equal(sent, 1, "not posted twice");
      assert.deepEqual(Object.getOwnPropertySymbols(found).map((k) => found[k]), [mine], "the review GitHub made is the answer");
      sent = 0;
      const e = await withRetry(what, async () => (sent += 1, fail()), landed(older), { origin: ORIGIN }).then(() => assert.fail("answered"), (x) => x);
      assert.equal(sent, RETRY.tries, "looked for, absent, posted again");
      assert.ok(unreachable(e), String(e));
      assert.deepEqual({ code: e.code, endpoint: e.endpoint }, { code: "HTTP 500", endpoint: what });
      // A create nothing can look for is not sent again, and ends on the outage too.
      sent = 0;
      const unchecked = await withRetry(what, async () => (sent += 1, fail()), createAgain(null), { origin: ORIGIN }).then(() => assert.fail("answered"), (x) => x);
      assert.deepEqual([sent, unreachable(unchecked)], [1, true]);
    },
  );
});

test("#1338: a DELETE whose answer was cut, sent again after the wait for its host, is done on GitHub's 404: the wait is no try, but the first may have removed it", async () => {
  await offline(
    (origin, probes) => (probes.length < 2 ? "ENETUNREACH" : null),
    async () => {
      waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
      const what = "DELETE repos/o/r/issues/7/labels/pendulum%3Areview";
      const tries = [];
      const done = await withRetry(what, async (n, reached) => {
        tries.push([n, reached]);
        if (tries.length === 1) throw cutTry(what, "ECONNRESET");
        if (goneOnRetry("DELETE", 404, reached)) return "gone";
        throw answerError(what, 404, new Headers(), '{"message":"Label does not exist"}');
      }, async () => true, { origin: ORIGIN });
      assert.equal(done, "gone");
      assert.deepEqual(tries, [[1, false], [1, true]], "the wait counted no try, and the second knows the first went out");
    },
  );
});

// --- #594: behind an HTTPS proxy (local mode's stages run with NODE_USE_ENV_PROXY=1), Node's fetch is undici's. ---

/**
 * A real HTTP proxy on a loopback port that answers each request as `answer(host)` says: a status, its own answer (to a
 * CONNECT, refusing the tunnel); or a port, the request carried to that loopback port (a working proxy, whatever host
 * was asked): a CONNECT as a tunnel, an absolute-URL request forwarded. Every request line is in `seen`.
 */
async function proxyOf(answer) {
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    const a = answer(new URL(req.url).hostname);
    if (a.status) return void res.writeHead(a.status, { "content-length": "0" }).end();
    const up = request({ host: "127.0.0.1", port: a.port, method: req.method, path: new URL(req.url).pathname, headers: req.headers }, (r) => (res.writeHead(r.statusCode, r.headers), r.pipe(res)));
    up.on("error", () => res.destroy());
    req.pipe(up);
  });
  proxy.on("connect", (req, sock, head) => {
    seen.push(`CONNECT ${req.url}`);
    sock.on("error", () => {});
    const a = answer(req.url.replace(/:\d+$/, ""));
    if (a.status) return void sock.end(`HTTP/1.1 ${a.status} Proxy Says No\r\nContent-Length: 0\r\n\r\n`);
    const up = connect(a.port, "127.0.0.1", () => {
      sock.write("HTTP/1.1 200 Connection established\r\n\r\n");
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on("error", () => sock.destroy());
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  return { seen, url: `http://127.0.0.1:${proxy.address().port}`, close: () => new Promise((r) => (proxy.closeAllConnections(), proxy.close(r))) };
}

/** Run node with `args` as its own process behind `proxy`, as local mode runs a stage; resolves {code, out}. */
const behind = (proxy, args, extraEnv = {}) =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: proxy.url, HTTP_PROXY: proxy.url, ...extraEnv } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", fail);
    child.on("close", (code) => (clearTimeout(timer), done({ code, out })));
  });

test("#965: a proxy's refusal of the tunnel is its status on Node's own CONNECT, never undici's message", () => {
  // undici's abort for a refused tunnel, in its words: the code alone, the status not read from them.
  const aborted = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Proxy response (502) !== 200 when HTTP Tunneling"), { code: "UND_ERR_ABORTED" }) });
  assert.equal(causeCode(aborted), "UND_ERR_ABORTED");
  assert.equal(unreachableCode(causeCode(aborted)), false);
  // Node's ERR_PROXY_TUNNEL to Pendulum's own CONNECT (fetchFailureCode's probe), its statusCode a plain value.
  assert.equal(unreachableCode(tunnelCode(Object.assign(new Error("reworded"), { code: "ERR_PROXY_TUNNEL", statusCode: 503 }))), true);
  assert.equal(unreachableCode(tunnelCode(Object.assign(new Error("reworded"), { code: "ERR_PROXY_TUNNEL", statusCode: 407 }))), false);
});

test("#965: an abort behind the proxy takes the check's own unreached code, not only a tunnel's status", () => {
  // The check of an http origin the proxy forwards: its 502 (no tunnel), a plain value; and a connect failure.
  assert.equal(unreachableCode(proxyFailureCode("UND_ERR_ABORTED", { code: "ERR_PROXY_502", tunnel: null })), true);
  assert.equal(proxyFailureCode("UND_ERR_ABORTED", { code: "ECONNREFUSED", tunnel: null }), "ECONNREFUSED");
  // The proxy answers the check: the abort stays as it was.
  assert.equal(proxyFailureCode("UND_ERR_ABORTED", { code: null, tunnel: null }), "UND_ERR_ABORTED");
});

test("#594: Node's fetch through a real proxy: its 5xx to CONNECT is the host unreached, its 4xx is not, and a host's own 502 through it is an answer", async () => {
  const upstream = createServer((req, res) => res.writeHead(502, { "content-type": "application/json" }).end('{"message":"Server Error"}'));
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const statuses = { "api.github.test": 502, "s503.github.test": 503, "s504.github.test": 504, "auth.github.test": 407, "deny.github.test": 403 };
  // A plain-http origin the proxy cannot reach: its 502, to a CONNECT (Node 24's fetch) or an absolute URL (Node 26's),
  // is the host unreached to the probe either way.
  const answers = { ...statuses, "down.github.test": 502 };
  const proxy = await proxyOf((host) => (answers[host] ? { status: answers[host] } : { port: upstream.address().port }));
  const net = pathToFileURL(join(import.meta.dirname, "..", "scripts", "lib", "network.mjs")).href;
  const origins = [...Object.keys(statuses).map((h) => `https://${h}`), "http://working.github.test"];
  const code = `import { fetchFailureCode, probe, unreachableCode } from ${JSON.stringify(net)};
const out = {};
for (const o of ${JSON.stringify(origins)}) {
  try { const r = await fetch(o, { signal: AbortSignal.timeout(20000) }); out[o] = { status: r.status }; }
  catch (e) { const code = await fetchFailureCode(e, o); out[o] = { code, unreachable: unreachableCode(code) }; }
}
out.probe = await probe("https://api.github.test");
out.probeHttpDown = await probe("http://down.github.test");
console.log(JSON.stringify(out));`;
  try {
    const r = await behind(proxy, ["--input-type=module", "-e", code]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(JSON.parse(r.out), {
      "https://api.github.test": { code: "PROXY_TUNNEL_502", unreachable: true },
      "https://s503.github.test": { code: "PROXY_TUNNEL_503", unreachable: true },
      "https://s504.github.test": { code: "PROXY_TUNNEL_504", unreachable: true },
      "https://auth.github.test": { code: "PROXY_TUNNEL_407", unreachable: false },
      "https://deny.github.test": { code: "PROXY_TUNNEL_403", unreachable: false },
      "http://working.github.test": { status: 502 },
      probe: "PROXY_TUNNEL_502",
      probeHttpDown: "ERR_PROXY_502",
    });
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});


test("#337: with no exit record while the host the stage gave up on still does not answer, the harness is not asked; the stage ends on the outage", async () => {
  const { bin } = fakeCodex({ fail: 0 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    await offline(
      () => "EAI_AGAIN",
      async () => {
        waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
        // The stage gives up on GitHub past its wait; the host still does not answer.
        const lost = await networkBack(ORIGIN, "EAI_AGAIN").then(() => assert.fail("answered"), (x) => x);
        assert.ok(lost instanceof NetworkDown, String(lost));
        const asked = sessionLib.exitRecord({ text: undefined, harness: "codex", model: "gpt-6.1-sol", session: { id: null, canResume: false }, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, eventsFile: join(bin, "events.jsonl"), deadlineAt: Date.now() + 60 * 60_000, maxUsd: 0 });
        await assert.rejects(asked, (x) => x instanceof NetworkDown && x.since === lost.since && x.origin === lost.origin);
        assert.equal(existsSync(join(bin, "calls.jsonl")), false, "no harness call");
      },
    );
  } finally {
    process.env.PATH = saved;
  }
});

test("runnerToolsEnd: a runner missing sandbox tools ends the stage as an outage the dispatcher relaunches; none missing goes on (#1001)", () => {
  const end = runnerToolsEnd({ PENDULUM_SANDBOX_MISSING: "socat rg" });
  assert.deepEqual({ exit: end.exit, cause: end.cause, stage: end.stage, notify: end.notify }, { exit: "blocked", cause: "outage", stage: "outage", notify: null });
  assert.equal(runnerToolsEnd({ PENDULUM_SANDBOX_MISSING: "" }), null);
  assert.equal(runnerToolsEnd({}), null);
});
