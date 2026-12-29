// #250: GitHub's primary rate limit spent is an outage of the API host whose end GitHub states (lib/network.mjs). A stage
// and serve wait for its reset, one sleep for all callers and nothing sent meanwhile; a stage whose reset is past its
// in-place bound ends at once (paused locally, a `provider-quota` Block elsewhere). Every other process fails fast with
// the error's code. A secondary limit keeps the client's own retries. GitHub's answers are plain values here.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { commentHold, quotaHold, restQuota, tickDeadlines, tickHoldUntil, tickLimit } from "../scripts/dispatch.mjs";
import { RETRY_WAKE_MS, nextWake } from "../scripts/lib/logic.mjs";
import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WRITE_GAP_MS, contentHold, nextHold, noteAccount } from "../scripts/lib/content-hold.mjs";
import { LIMIT_WAIT_MS, RETRY, answerError, contentGate, contentHeld, contentOpen, createAgain, githubLimit, graphqlError, rateLimitOf, spentMark, withRetry } from "../scripts/lib/github.mjs";
import { NetworkDown, OUTAGE, RATE_LIMIT_SPENT, githubOrigin, noteSpent, spentMeetings, quotaKey, quotaNow, quotaResource, resetNetwork, secondaryKey, spentCandidate, spentResetOf, spentUntil, stopWaiting, unreachable, waitOutages } from "../scripts/lib/network.mjs";
import { HOLD_MAX_MS, accountHolds, holdsDir } from "../scripts/lib/holds.mjs";
import { processRecord, processStopped } from "../scripts/lib/proc.mjs";
import { blockWrites, outageExit, questionWrites, refusedOutright } from "../scripts/lib/session.mjs";

const ORIGIN = "https://api.github.test";
const CORE = restQuota("t", ORIGIN);
const START = Date.parse("2026-11-14T08:47:00Z");
/** GitHub's headers for a spent primary limit, reset at `resetMs`. */
const spentHeaders = (resetMs) => ({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(resetMs / 1000)) });
/** GitHub's refusal of `what` for its primary limit spent until `resetAt`, as markSpent marks it once GitHub's count has none left. */
const spentError = (what, resetAt, status = 403) => Object.assign(answerError(what, status, new Headers(spentHeaders(resetAt)), JSON.stringify({ message: "API rate limit exceeded for user ID 1." })), { code: RATE_LIMIT_SPENT, resetAt });

/**
 * Both clocks faked (the client's retries, the network waits), from START. A sleep is held until `release()` moves `now`
 * past it, so a test can start more calls while one waits. Log lines are in `lines`.
 */
async function clocks(fn) {
  const saved = { retry: { sleep: RETRY.sleep, now: RETRY.now, random: RETRY.random }, outage: { sleep: OUTAGE.sleep, now: OUTAGE.now, random: OUTAGE.random } };
  let t = START;
  const held = [];
  const sleep = (ms) => new Promise((resolve) => held.push({ ms, at: t + ms, resolve }));
  const release = async () => {
    await new Promise((r) => setImmediate(r));
    const next = held.sort((a, b) => a.at - b.at).shift();
    if (!next) return null;
    t = Math.max(t, next.at);
    next.resolve();
    await new Promise((r) => setImmediate(r));
    return next.ms;
  };
  Object.assign(RETRY, { sleep, now: () => t, random: () => 0.5 });
  Object.assign(OUTAGE, { sleep, now: () => t, random: () => 0.5 });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...more) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...more));
  try {
    return await fn({ lines, held, release, now: () => t });
  } finally {
    process.stdout.write = write;
    resetNetwork();
    Object.assign(RETRY, saved.retry);
    Object.assign(OUTAGE, saved.outage);
  }
}

const limitLines = (lines) => lines.filter((l) => /\[pendulum\] network: GitHub's \S+ API rate limit/.test(l));
const retryLines = (lines) => lines.filter((l) => /\[pendulum\] GitHub /.test(l));
const settle = () => new Promise((r) => setImmediate(r));

test("a waiting process: a spent primary limit waits to its reset for all callers, nothing sent meanwhile, a create sent again; one line in, one out", async () => {
  const reset = START + 20 * 60_000;
  await clocks(async ({ lines, held, release, now }) => {
    let waits = 0;
    waitOutages({ onWait: () => (waits += 1) });
    const sent = [];
    // One call against the core quota: refused while the limit is spent, `value` after the reset.
    const call = (what, value, again = async () => true) =>
      withRetry(what, async () => {
        sent.push({ what, at: now() });
        if (now() < reset) throw spentError(what, reset);
        return value;
      }, again, { origin: ORIGIN, quota: CORE });
    const first = call("GET repos/o/r/issues/7", { ok: 7 });
    await settle();
    await settle();
    assert.equal(held.length, 1, "one sleep, to the reset");
    // Callers that come while it waits, a create among them: not sent.
    const later = [call("GET repos/o/r/pulls", { ok: "pulls" }), call("POST repos/o/r/issues/7/comments", { id: 9 }, createAgain(null))];
    await settle();
    assert.equal(sent.length, 1, "no request goes to GitHub while the limit is spent");
    assert.equal(held.length, 1, "the later callers wait on the same sleep");
    assert.equal(waits, 3, "each caller's wait is told to the process");
    const slept = await release();
    assert.ok(slept >= reset - START && slept <= reset - START + OUTAGE.quotaJitterMs, `the reset plus a little jitter: ${slept}`);
    assert.deepEqual(await Promise.all([first, ...later]), [{ ok: 7 }, { ok: "pulls" }, { id: 9 }]);
    assert.ok(sent.slice(1).every((r) => r.at >= reset), "every later request after the reset");
    assert.equal(sent.filter((r) => r.what.startsWith("POST")).length, 1, "the create once");
    assert.equal(limitLines(lines).length, 2, lines.join(""));
    assert.match(limitLines(lines)[0], /rate limit on api\.github\.test is spent until Nov 14, 9:07:00 AM UTC; no request goes against it until then/);
    assert.match(limitLines(lines)[1], /has reset; requests go again after 20 min/);
    assert.deepEqual(retryLines(lines), [], "no try spent on it");

    // A secondary limit in the same process keeps the client's retries: GitHub's Retry-After, no wait for a reset.
    const secondary = { "retry-after": "60", ...spentHeaders(now() + 50 * 60_000) };
    assert.equal(spentCandidate(new Headers(secondary)), false, "a Retry-After is the secondary limit's own wait");
    const what = "GET repos/o/r/issues/8";
    let n = 0;
    const sec = withRetry(what, async () => {
      n += 1;
      if (n === 1) throw answerError(what, 403, new Headers(secondary), JSON.stringify({ message: "You have exceeded a secondary rate limit." }));
      return { ok: 1 };
    }, async () => true, { origin: ORIGIN, quota: CORE });
    const secSlept = await release();
    assert.deepEqual(await sec, { ok: 1 });
    assert.ok(secSlept >= 60_000 && secSlept < 90_000, `Retry-After, spread upward: ${secSlept}`);
    assert.equal(retryLines(lines).length, 1);
    assert.match(retryLines(lines)[0], /GitHub GET repos\/o\/r\/issues\/8: rate limited \(HTTP 403\); try 2 of 4/);
    assert.equal(limitLines(lines).length, 2, "no rate-limit wait for a secondary limit");
  });
});

test("a stage: a spent limit whose reset is past its wait ends at once on that limit, with no sleep", async () => {
  await clocks(async ({ lines, held, now }) => {
    waitOutages({ until: (since) => since + OUTAGE.stageWaitMs });
    const reset = now() + 20 * 60_000;
    const e = await withRetry("GET repos/o/r/issues/7", async () => {
      throw spentError("GET repos/o/r/issues/7", reset);
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => null, (x) => x);
    assert.ok(e instanceof NetworkDown, String(e));
    assert.deepEqual({ code: e.code, resetAt: e.resetAt, origin: e.origin }, { code: RATE_LIMIT_SPENT, resetAt: reset, origin: ORIGIN });
    assert.equal(held.length, 0, "no sleep");
    assert.equal(now(), START, "no time waited");
    assert.match(limitLines(lines).join(""), /spent until Nov 14, 9:07:00 AM UTC, past this process's wait \(until .*\); no longer waiting for it/);
  });
});

test("a process that does not wait (dispatcher, doctor, setup, launcher) fails fast on a spent limit, with the code and the reset; a near reset keeps the client's retry", async () => {
  await clocks(async ({ lines, held, release }) => {
    let sent = 0;
    const far = await withRetry("GET repos/o/r/far", async () => {
      sent += 1;
      throw spentError("GET repos/o/r/far", START + 20 * 60_000, 429);
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => null, (x) => x);
    assert.deepEqual({ code: far?.code, status: far.status, rateLimited: far.rateLimited, resetAt: far.resetAt }, { code: RATE_LIMIT_SPENT, status: 429, rateLimited: true, resetAt: START + 20 * 60_000 });
    assert.equal(held.length, 0, "no wait");
    assert.equal(sent, 1, "one request");
    assert.deepEqual(limitLines(lines), []);
    // A reset inside the client's 90 s bound: its own retry, as before; the answer clears the process's record of it.
    noteSpent(CORE, START + 30_000);
    let tries = 0;
    const near = withRetry("GET repos/o/r/near", async () => {
      tries += 1;
      if (tries === 1) throw spentError("GET repos/o/r/near", START + 30_000);
      return { ok: 1 };
    }, async () => true, { origin: ORIGIN, quota: CORE });
    const slept = await release();
    assert.deepEqual(await near, { ok: 1 });
    assert.ok(slept >= 30_000 && slept < 45_000, String(slept));
    assert.match(retryLines(lines).at(-1), /rate limited \(HTTP 403\); try 2 of 4/);
    assert.equal(spentUntil(CORE), null, "an answer clears it");
  });
});

test("dispatch: a tick that met its token's REST quota spent in a read it went on without starts nothing; a GraphQL-only limit holds nothing", async () => {
  const reset = START + 20 * 60_000;
  await clocks(async () => {
    // The tick reads the core quota's record (restQuota): a spent GraphQL quota is a key of its own, either way round.
    const graphqlKey = quotaKey(`${ORIGIN}/graphql`, "t");
    assert.equal(quotaResource(`${ORIGIN}/graphql`), "graphql");
    assert.notEqual(restQuota("t", ORIGIN), graphqlKey);
    assert.notEqual(restQuota("t", ORIGIN), restQuota("u", ORIGIN), "each token's own");
    noteSpent(CORE, reset);
    assert.equal(spentUntil(graphqlKey), null, "a REST-only limit holds no GraphQL call");
    resetNetwork();
    noteSpent(graphqlKey, reset);
    assert.equal(spentUntil(CORE), null);
    const graphqlOnly = { ready: [5], skipped: [], reason: "" };
    assert.equal(quotaHold(graphqlOnly, spentUntil(CORE)), null);
    assert.deepEqual(graphqlOnly.ready, [5]);
    noteSpent(CORE, reset);
    const restOut = { ready: [5], skipped: [], reason: "" };
    const why = quotaHold(restOut, spentUntil(CORE));
    assert.match(why, /^GitHub's API rate limit asks to wait until Nov 14, 9:07:00 AM UTC; no new stage starts until then$/);
    assert.deepEqual(restOut, { ready: [], skipped: [{ number: 5, reason: why }], reason: why });
  });
});

test("#534: a count read that crosses a second puts the reset no earlier than GitHub's, read through the count's own Date", () => {
  // The refusal at 08:47:00.000; GitHub's count answers 1.2 s later, its Date (whole seconds) 08:47:01. Read through
  // that Date against the time the refusal came, the reset would land a second before GitHub's.
  const reset = Math.ceil((START + 20 * 60_000) / 1000);
  const headers = new Headers(spentHeaders(reset * 1000));
  const count = quotaNow({ resources: { core: { limit: 5000, remaining: 0, reset } } }, "core", new Date(START + 1200).toUTCString());
  const at = spentResetOf(headers, count, START + 1200);
  assert.ok(at >= reset * 1000 && at < reset * 1000 + 1000, new Date(at).toISOString());
  assert.ok(spentResetOf(headers, count, START) < reset * 1000, "read against the refusal's time it would be early");
});

test("#965: a 403 is the rate limit by its headers or its documentation_url, never its message", () => {
  // A secondary limit's 403 with neither header: its body's documentation_url, as GitHub's API sends it, names the page.
  const headers = new Headers({ "x-ratelimit-remaining": "4999" });
  const secondary = JSON.stringify({ message: "reworded", documentation_url: "https://docs.github.com/free-pro-team@latest/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits" });
  assert.equal(answerError("POST /x", 403, headers, secondary).rateLimited, true);
  // Another section of the same page (a heading GitHub renamed): still the rate-limit page it cites.
  const renamed = JSON.stringify({ message: "reworded", documentation_url: "https://docs.github.com/free-pro-team@latest/rest/overview/rate-limits-for-the-rest-api#secondary-limits" });
  assert.equal(answerError("POST /x", 403, headers, renamed).rateLimited, true);
  // The same words with another section (no access): a refusal for another reason.
  const denied = JSON.stringify({ message: "You have exceeded a secondary rate limit.", documentation_url: "https://docs.github.com/rest/issues/comments#create-an-issue-comment" });
  assert.equal(answerError("POST /x", 403, headers, denied).rateLimited, false);
});

test("#420: GitHub's count of the quota (GET /rate_limit) or the rate-limit page its refusal cites, not the answer's words, says a refusal is the primary limit spent", () => {
  const reset = Math.ceil((START + 20 * 60_000) / 1000);
  const headers = new Headers(spentHeaders(START + 20 * 60_000));
  const left = (remaining) => quotaNow({ resources: { core: { limit: 5000, remaining, reset } } }, "core");
  // A 403 on the last quota point for another reason (no access, abuse detection), and a 429 with no Retry-After whose
  // quota still has points (a secondary limit): rate limited, a candidate, but the count has some left: not spent.
  for (const status of [403, 429]) assert.equal(rateLimitOf(status, headers), true, String(status));
  assert.equal(spentCandidate(headers), true);
  assert.equal(spentResetOf(headers, left(4999), START), null);
  // GitHub's primary limit in words the client has never seen: the count has none left, so it is spent until its reset.
  assert.equal(spentResetOf(headers, left(0), START), reset * 1000);
  // No count to read (GET /rate_limit refused): the answer's own headers stand, as GitHub documents them.
  assert.equal(quotaNow({ message: "Not Found" }, "core"), null);
  assert.equal(spentResetOf(headers, null, START), reset * 1000);

  // markSpent's decision (spentMark): the count of the quota the answer names, then the mark.
  const limited = { rateLimited: true };
  const url = `${ORIGIN}/repos/o/r/issues/7`;
  assert.deepEqual(spentMark(limited, headers, { url, now: START }), { read: "core" }, "read GitHub's count first");
  assert.deepEqual(spentMark(limited, new Headers({ ...spentHeaders(START + 20 * 60_000), "x-ratelimit-resource": "search" }), { url, now: START }), { read: "search" }, "the quota the answer names");
  assert.deepEqual(spentMark(limited, headers, { url: `${ORIGIN}/graphql`, now: START }), { read: "graphql" });
  // The mark carries the code: a spent limit, which a waiting process waits out to its reset, never a secondary limit's retry.
  assert.deepEqual(spentMark(limited, headers, { url, now: START, count: left(0) }), { code: RATE_LIMIT_SPENT, resetAt: reset * 1000 });
  assert.deepEqual(spentMark(limited, headers, { url, now: START, count: null }), { code: RATE_LIMIT_SPENT, resetAt: reset * 1000 }, "no count: the headers");
  assert.equal(spentMark(limited, headers, { url, now: START, count: left(4999) }), null);
  // GitHub's refusal citing its rate-limit page, as its primary limit's body does (seen live: refused
  // for minutes while the count read thousands left): spent until the answer's own reset, whatever the count says.
  const cited = answerError("GET /x", 403, headers, JSON.stringify({ message: "API rate limit exceeded for user ID 1.", documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api" }));
  assert.equal(cited.limitDoc, true);
  assert.deepEqual(spentMark(cited, headers, { url, now: START, count: left(4999) }), { code: RATE_LIMIT_SPENT, resetAt: reset * 1000 });
  // Its reset already past (a new window since): nothing to wait for, the count decides.
  assert.equal(spentMark(cited, headers, { url, now: reset * 1000 + 1000, count: left(4999) }), null);
  // The last quota point refused for another reason cites another page: the count decides.
  const denied = answerError("GET /x", 403, headers, JSON.stringify({ message: "Resource not accessible by personal access token", documentation_url: "https://docs.github.com/rest/pulls/comments" }));
  assert.equal(denied.limitDoc, false);
  assert.equal(spentMark(denied, headers, { url, now: START, count: left(4999) }), null);
  // Already held at or after this answer's reset: the same spent window, the answer's reset, with no read.
  assert.deepEqual(spentMark(limited, headers, { held: reset * 1000, url, now: START }), { code: RATE_LIMIT_SPENT, resetAt: reset * 1000 });
  assert.deepEqual(spentMark(limited, headers, { held: reset * 1000 + 60_000, url, now: START }), { code: RATE_LIMIT_SPENT, resetAt: reset * 1000 });
  assert.deepEqual(spentMark(limited, headers, { held: reset * 1000 - 1000, url, now: START }), { read: "core" }, "an earlier window is read again");
  // No candidate: not rate limited, or a secondary limit's Retry-After.
  assert.equal(spentMark({ rateLimited: false }, headers, { url, now: START }), null);
  assert.equal(spentMark(limited, new Headers({ ...spentHeaders(START + 20 * 60_000), "retry-after": "60" }), { url, now: START }), null);
});

test("#20: GitHub's rate limit past the client's retries is its quota's outage (a stage pauses on it), another 403 stays a refusal (a Block)", async () => {
  const doc = "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits";
  // A secondary limit asking two minutes, past the 90 s bound; and a 403 on the last quota point citing another page.
  const limited = () => answerError("GET repos/o/r/pulls/35/comments", 403, new Headers({ "retry-after": "120" }), JSON.stringify({ message: "reworded", documentation_url: doc }));
  const denied = () => answerError("GET repos/o/r/pulls/35/comments", 403, new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" }), JSON.stringify({ message: "Resource not accessible", documentation_url: "https://docs.github.com/rest/pulls/comments" }));
  assert.equal(githubLimit(limited()), true);
  assert.equal(githubLimit(answerError("GET /x", 429, new Headers(), "{}")), true, "a 429 is always the limit");
  assert.equal(githubLimit(graphqlError(200, new Headers(), { errors: [{ type: "RATE_LIMITED", message: "reworded" }] }, "")), true, "GraphQL's RATE_LIMITED");
  assert.equal(denied().rateLimited, true, "rate limited by its headers");
  assert.equal(githubLimit(denied()), false, "but no limit of GitHub's own: a refusal of the request");

  const what = "GET repos/o/r/pulls/35/comments";
  await clocks(async ({ release }) => {
    const e = await withRetry(what, async () => {
      throw limited();
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => assert.fail("answered"), (x) => x);
    assert.equal(unreachable(e), true, "the outage the stage's catch reads, never a crash");
    assert.deepEqual({ code: e.code, origin: e.origin, since: e.since, resetAt: e.resetAt, key: e.key, endpoint: e.endpoint }, { code: RATE_LIMIT_SPENT, origin: ORIGIN, since: START, resetAt: START + 120_000, key: secondaryKey(CORE), endpoint: what });
    // Locally the stage ends paused until the reset, writing nothing to GitHub; the serve resumes it after.
    const ends = [];
    const blocks = [];
    await outageExit(e, { local: true, records: [], finish: async (...a) => ends.push(a), block: async (r) => blocks.push(r) });
    assert.equal(ends[0][0], "paused");
    assert.equal(ends[0][2].reset, new Date(START + 120_000).toISOString());
    assert.deepEqual(blocks, []);
    resetNetwork();

    const call = withRetry(what, async () => {
      throw denied();
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => assert.fail("answered"), (x) => x);
    while ((await release()) !== null);
    const refused = await call;
    assert.equal(unreachable(refused), false, "a refusal of the request: the stage Blocks on it");
    assert.equal(refused.code, undefined);
  });
});

test("#20: a rate limit whose stated wait is already past waits GitHub's minute between tries and as its outage's reset", async () => {
  const doc = JSON.stringify({ message: "reworded", documentation_url: "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api" });
  // Retry-After: 0, and an older docs page with a Retry-After (GitHub's ask, whatever page it cites) or none at all.
  const now0 = () => answerError("GET repos/o/r/issues/20", 403, new Headers({ "retry-after": "0" }), doc);
  assert.equal(now0().waitMs, 0);
  for (const body of [JSON.stringify({ message: "x", documentation_url: "https://docs.github.com/rest/overview/resources-in-the-rest-api#secondary-rate-limits" }), "{}"]) {
    assert.equal(githubLimit(answerError("GET /x", 403, new Headers({ "retry-after": "30" }), body)), true, body);
  }
  await clocks(async ({ release, now }) => {
    const sent = [];
    const call = withRetry("GET repos/o/r/issues/20", async () => {
      sent.push(now());
      throw now0();
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => assert.fail("answered"), (x) => x);
    while ((await release()) !== null);
    const e = await call;
    assert.ok(sent.length >= 2 && sent.every((t, i) => i === 0 || t - sent[i - 1] >= LIMIT_WAIT_MS), `tries a minute apart: ${sent.map((t) => t - START)}`);
    assert.equal(unreachable(e), true);
    assert.ok(e.resetAt >= now() + LIMIT_WAIT_MS, "its reset a minute ahead at least, never now");
  });
});

test("#20: off the local route GitHub's rate limit past the retries waits for its reset, then Blocks as an outage the dispatcher relaunches", async () => {
  await clocks(async ({ release, now }) => {
    const e = await withRetry("GET repos/o/r/pulls/35/comments", async () => {
      throw answerError("GET repos/o/r/pulls/35/comments", 403, new Headers({ "retry-after": "120" }), "{}");
    }, async () => true, { origin: ORIGIN, quota: CORE }).then(() => assert.fail("answered"), (x) => x);
    const blocks = [];
    const ends = [];
    const exit = outageExit(e, { local: false, records: [], deadlineAt: START + 10 * 60_000, finish: async (...a) => ends.push(a), block: async (reason, cause) => blocks.push({ reason, cause, at: now() }) });
    while ((await release()) !== null);
    await exit;
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].cause, "outage");
    assert.ok(blocks[0].at >= e.resetAt, "written after the reset, not into the limit");
    assert.equal(ends[0][0], "blocked");
  });
});

test("#20: a Block's record goes before its draft; a Question's refused record takes its PR back out of draft, one that may have landed does not", async () => {
  const refused = answerError("POST repos/o/r/issues/20/comments", 422, new Headers(), JSON.stringify({ message: "Validation Failed" }));
  const limited = answerError("POST repos/o/r/issues/20/comments", 403, new Headers({ "retry-after": "60" }), "{}");
  const unsent = Object.assign(new Error("connect"), { unsent: true, status: 0 });
  const bad = answerError("POST repos/o/r/issues/20/comments", 502, new Headers(), "bad gateway");
  const lost = Object.assign(new Error("socket hang up"), { transport: true, unsent: false, status: 0 });
  for (const e of [refused, limited, unsent]) assert.equal(refusedOutright(e), true, e.message);
  for (const e of [bad, lost]) assert.equal(refusedOutright(e), false, e.message);

  const writes = (fail) => {
    const done = [];
    return { done, record: async () => (fail ? Promise.reject(fail) : done.push("record")), draft: async (on) => done.push(`draft ${on}`) };
  };
  const ready = { number: 35, draft: false };
  let w = writes(null);
  await blockWrites({ pr: ready, ...w });
  assert.deepEqual(w.done, ["record", "draft true"], "the record first");
  w = writes(limited);
  await assert.rejects(blockWrites({ pr: ready, ...w }), (x) => x === limited);
  assert.deepEqual(w.done, [], "no record, no draft: the PR stays ready for the stage's resume");
  // A notice GitHub refuses once the record is written: the exit is applied, and a later pass posts the notice.
  w = writes(null);
  await blockWrites({ pr: ready, ...w, say: () => (w.done.push("say"), Promise.reject(refused)) });
  assert.deepEqual(w.done, ["record", "draft true", "say"]);

  for (const [fail, undo] of [[refused, true], [limited, true], [bad, false], [lost, false]]) {
    w = writes(fail);
    await assert.rejects(questionWrites({ pr: ready, ...w }), (x) => x === fail);
    assert.deepEqual(w.done, undo ? ["draft false"] : [], fail.message);
  }
  w = writes(refused);
  await assert.rejects(questionWrites({ pr: { number: 35, draft: true }, ...w }));
  assert.deepEqual(w.done, [], "a PR that was a draft already stays one");
});

test("a refusal met together never lengthens the hold, one after it doubles it", () => {
  const first = nextHold(null, { sentAt: START, now: START + 1000 });
  assert.equal(first.until, START + 61_000, "GitHub's documented minute");
  assert.deepEqual(nextHold(first, { sentAt: START, now: START + 2000 }), first);
  assert.equal(nextHold(first, { sentAt: first.until, now: first.until }).until, first.until + 120_000);
  assert.equal(nextHold(first, { askedMs: 5000, sentAt: first.until, now: first.until }).until, first.until + 5000, "the time GitHub gives stands");
});

test("a refusal received in the send millisecond counts only once", () => {
  const first = nextHold(null, { sentAt: START, now: START });
  assert.equal(nextHold(first, { sentAt: START, now: START + 1 }).n, 1);
});

test("a token known only on disk shares the account's one content record", async () => {
  const dir = join(holdsDir(), "names");
  noteAccount(ORIGIN, "a", 7, dir);
  const other = await import("../scripts/lib/content-hold.mjs?other");
  other.noteAccount(ORIGIN, "b", 7, dir);
  const a = contentHold(ORIGIN, "a", dir);
  const b = contentHold(ORIGIN, "b", dir);
  assert.equal(b.key, a.key);
  b.refused(START, null, START);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith("github-content.")).length, 1);
});

test("a success on another token resets consecutive refusals for the whole account", () => {
  noteAccount(ORIGIN, "first", 8);
  noteAccount(ORIGIN, "next", 8);
  const a = contentHold(ORIGIN, "first");
  const b = contentHold(ORIGIN, "next");
  assert.equal(a.refused(0, null, 0).until, 60_000);
  const twice = a.refused(65_000, null, 65_000);
  assert.equal(twice.until, 185_000);
  assert.equal(twice.n, 2);
  b.sending(twice.until);
  b.landed(twice.until);
  assert.equal(a.read(twice.until).sent, twice.until);
  const after = a.refused(186_000, null, 186_000);
  assert.equal(after.n, 1);
  assert.equal(after.until, 246_000);
});

test("an earlier send's success leaves a newer refusal standing", () => {
  const a = contentHold(ORIGIN, "late");
  const b = contentHold(ORIGIN, "late");
  a.refused(0, null, 0);
  a.sending(START);
  const newer = b.refused(START, null, START + 1);
  a.landed(START + 2);
  assert.equal(b.read(START + 2).until, newer.until);
});

test("the first create takes its turn without sleeping", async () => {
  await clocks(async ({ held, now }) => {
    const gate = contentGate("POST", ORIGIN, "alone", true);
    const result = gate.enter({});
    await settle();
    assert.equal(held.length, 0);
    assert.equal(await result, false);
    assert.equal(contentHold(ORIGIN, "alone").read(now()).sent, now());
    gate.landed();
  });
});

function burst(id) {
  const tokens = ["x", "y", "z"].map((t) => t + id);
  for (const token of tokens) noteAccount(ORIGIN, token, id);
  return tokens.flatMap((token) => Array.from({ length: 3 }, () => contentGate("POST", ORIGIN, token, true)));
}

test("nine creates on three tokens send a second apart without a hold", async () => {
  await clocks(async ({ release, now }) => {
    const sent = [];
    const calls = burst(9).map(async (gate) => {
      await gate.enter({});
      sent.push(now() - START);
      await OUTAGE.sleep(300);
      gate.landed();
    });
    while ((await release()) !== null);
    await Promise.all(calls);
    assert.deepEqual(sent, Array.from({ length: 9 }, (_, i) => i * 1000));
  });
});

test("an opening admits three successes and just one refusal before everyone waits again", async () => {
  await clocks(async ({ release, now }) => {
    waitOutages();
    const gates = burst(10);
    const store = contentHold(ORIGIN, "x10");
    store.refused(now(), null, now());
    const sent = [];
    const calls = gates.map(async (gate) => {
      await gate.enter({});
      sent.push(now());
      if (sent.length <= 3) gate.landed();
      else {
        gate.failed({ rateLimited: true, status: 429 }, now());
        gate.leave();
      }
    });
    const done = Promise.allSettled(calls);
    while ((await release()) !== null);
    const [wake] = sent;
    assert.ok(wake >= START + LIMIT_WAIT_MS);
    assert.deepEqual(sent, [wake, wake + 1000, wake + 2000, wake + 3000]);
    const hold = store.read(now());
    assert.equal(hold.n, 1);
    assert.equal((await done).filter((r) => r.reason?.resetAt === hold.until && r.reason.heldUntil === hold.until).length, 5);
  });
});

test("the first waiter sends first through a hold and its own refusal", async () => {
  await clocks(async ({ held, release, now }) => {
    contentHold(ORIGIN, "order").refused(now(), WRITE_GAP_MS, now());
    const sent = [];
    const post = async (id) => {
      const gate = contentGate("POST", ORIGIN, "order", true);
      await gate.enter({});
      sent.push(id);
      if (id === 1) {
        gate.failed({ status: 429, rateLimited: true, waitMs: WRITE_GAP_MS }, now());
        await gate.enter({});
        sent.push(id);
      }
      gate.landed();
    };
    const done = Promise.all([post(1), post(2)]);
    await settle();
    held.reverse(); // The second wakes first at both openings.
    while ((await release()) !== null);
    await done;
    assert.deepEqual(sent, [1, 1, 2]);
  });
});

test("a new arrival cannot pass a waiting create", () => {
  const first = contentHold(ORIGIN, "line");
  const waiting = contentHold(ORIGIN, "line");
  assert.ok(first.take());
  assert.equal(waiting.take(), false);
  first.leave();
  assert.equal(first.take(), false);
  assert.ok(waiting.take());
  waiting.leave();
  first.leave();
});

test("an unwritable folder still gives this process one turn and one last send", () => {
  const dir = join(holdsDir(), "unwritable");
  mkdirSync(holdsDir(), { recursive: true, mode: 0o700 });
  writeFileSync(dir, "");
  const a = contentHold(ORIGIN, "local", dir);
  const b = contentHold(ORIGIN, "local", dir);
  assert.ok(a.take());
  a.sending(START);
  assert.equal(b.take(), false);
  a.landed(START);
  assert.ok(b.take());
  assert.equal(b.read(START).sent, START);
  b.leave();
});

test("a lease waits for the turn and declines a hold that appeared meanwhile", async () => {
  await clocks(async ({ held, release, now }) => {
    const owner = contentHold(ORIGIN, "lease");
    assert.ok(owner.take());
    const lease = contentGate("POST", ORIGIN, "lease", false);
    const call = lease.enter({}).catch((e) => e);
    await settle();
    assert.equal(held.length, 1);
    const hold = owner.refused(now(), WRITE_GAP_MS, now());
    owner.leave();
    await release();
    assert.equal(held.length, 0);
    assert.equal((await call).heldUntil, hold.until);
    assert.equal(owner.read(now()).n, 1);
  });
});

test("an unanswered create keeps the turn past the gap but a waiter can give up", async () => {
  await clocks(async ({ release, now, held }) => {
    const owner = contentGate("POST", ORIGIN, "slow", true);
    await owner.enter({});
    const waiter = contentGate("POST", ORIGIN, "slow", true);
    const end = now() + WRITE_GAP_MS;
    const result = waiter.enter({ end }).catch((e) => e);
    await release();
    assert.equal(held.length, 0);
    assert.equal((await result).heldUntil, end + WRITE_GAP_MS);
    const store = contentHold(ORIGIN, "slow");
    assert.ok(store.busy());
    owner.landed();
    assert.ok(store.take());
    store.leave();
  });
});

test("GitHub's own time for a request over, an unanswered create no longer holds up the next", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = contentGate("POST", ORIGIN, "lost", true);
  await slow.enter({});
  const next = contentHold(ORIGIN, "lost");
  assert.equal(next.take(), false);
  t.mock.timers.tick(RETRY.gatewayMs);
  assert.ok(next.take());
  slow.landed();
  assert.ok(next.busy(), "a late answer leaves the next one's turn alone");
  next.leave();
});

test("taking turns holds no start; a limit does", () => {
  const store = contentHold(githubOrigin(), "starts");
  assert.ok(store.take());
  store.sending(START);
  assert.equal(contentHeld(null, "starts"), null);
  store.leave();
});

test("a stage that stopped waiting for outages still takes its turn", async () => {
  await clocks(async ({ release }) => {
    waitOutages();
    stopWaiting();
    const [first, last] = [1, 2].map(() => contentGate("POST", ORIGIN, "ending", true));
    await first.enter({});
    const sent = last.enter({});
    await release();
    first.landed();
    while ((await release()) !== null);
    assert.equal(await sent, true);
    last.landed();
  });
});

test("a waiter that died in the line holds up nobody", () => {
  const dir = join(holdsDir(), "line-dead");
  const store = contentHold(ORIGIN, "behind", dir);
  assert.ok(store.take());
  const name = readdirSync(dir).find((f) => f.endsWith(".turn")).replace(/turn$/, "wait.0");
  store.leave();
  writeFileSync(join(dir, name), JSON.stringify({ ...processRecord(), start: "1", order: 1 }), { mode: 0o600 });
  assert.ok(store.take());
  store.leave();
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".wait.")), []);
});

test("a process that lost its turn while stopped leaves the new holder's alone", () => {
  const dir = join(holdsDir(), "resumed");
  const store = contentHold(ORIGIN, "resumed", dir);
  assert.ok(store.take());
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".turn")));
  writeFileSync(file, JSON.stringify(processRecord(process.ppid)));
  store.leave();
  assert.ok(store.busy());
});

test("the loop and its stages share the hold on their App token, and its record goes once no hold can last", () => {
  const dir = join(holdsDir(), "app");
  noteAccount(ORIGIN, "app", null, dir);
  const hold = contentHold(ORIGIN, "app", dir).refused(START, null, START);
  const [name] = readdirSync(dir);
  assert.equal(JSON.parse(readFileSync(join(dir, name), "utf8")).until, hold.until);
  const written = lstatSync(join(dir, name)).mtimeMs;
  accountHolds({ dir }).until("a", written + HOLD_MAX_MS);
  assert.equal(readdirSync(dir).length, 1);
  accountHolds({ dir }).until("a", written + HOLD_MAX_MS + 1000);
  assert.equal(readdirSync(dir).length, 0);
});

test("a waiter passed over while it was stopped takes a new place in the line", () => {
  const dir = join(holdsDir(), "passed");
  const holder = contentHold(ORIGIN, "passed", dir);
  const waiter = contentHold(ORIGIN, "passed", dir);
  assert.ok(holder.take());
  const before = readdirSync(dir);
  assert.equal(waiter.take(), false);
  rmSync(join(dir, readdirSync(dir).find((f) => !before.includes(f))));
  assert.equal(waiter.take(), false);
  holder.leave();
  assert.ok(waiter.take());
  waiter.leave();
});

test("a stopped process keeps no turn", { skip: process.platform === "win32" }, () => {
  const dir = join(holdsDir(), "stopped");
  const store = contentHold(ORIGIN, "stopped", dir);
  assert.ok(store.take());
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".turn")));
  store.leave();
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    writeFileSync(file, JSON.stringify(processRecord(child.pid)));
    assert.equal(store.take(), false);
    store.leave();
    child.kill("SIGSTOP");
    while (!processStopped(child.pid));
    assert.ok(store.take());
    store.leave();
  } finally {
    child.kill("SIGKILL");
  }
});

test("a failed create releases a turn even without a hold", async () => {
  const gate = contentGate("POST", ORIGIN, "throw", true);
  const failure = new Error();
  await assert.rejects(withRetry("POST", () => { throw failure; }, createAgain(null), { gate }), (e) => e === failure);
  assert.equal(contentHold(ORIGIN, "throw").busy(), false);
});

test("aborting during the gap releases the turn", async () => {
  await clocks(async ({ release }) => {
    const store = contentHold(ORIGIN, "abort");
    store.sending(START);
    const stop = new AbortController();
    const gate = contentGate("POST", ORIGIN, "abort", true);
    const call = gate.enter({ signal: stop.signal });
    await settle();
    assert.ok(store.busy());
    stop.abort();
    const ended = assert.rejects(call, (e) => e === stop.signal.reason);
    await release();
    await ended;
    assert.equal(store.busy(), false);
  });
});

test("a bound shorter than the remaining gap gives up the turn without sending", async () => {
  await clocks(async ({ held }) => {
    const store = contentHold(ORIGIN, "bound");
    store.sending(START);
    const gate = contentGate("POST", ORIGIN, "bound", true);
    const ended = assert.rejects(gate.enter({ end: START }), { heldUntil: START + WRITE_GAP_MS });
    await settle();
    assert.equal(held.length, 0);
    await ended;
    assert.equal(store.busy(), false);
  });
});

test("waiting for a lease to be possible does not spend a send", async () => {
  noteAccount(githubOrigin(), "open", 11);
  await clocks(async ({ now }) => {
    await contentOpen("issues", { token: "open" });
    assert.equal(contentHold(githubOrigin(), "open").read(now()), null);
  });
});

test("a refused create and the next create behind it leave the login's REST quota alone", async () => {
  const token = "creates";
  noteAccount(githubOrigin(), token, 12);
  const gate = contentGate("POST", githubOrigin(), token, false);
  const since = spentMeetings();
  await gate.enter({});
  const refusal = answerError("POST", 403, new Headers({ "retry-after": "60" }), "{}");
  assert.throws(() => gate.failed(refusal, Date.now()), (e) => e === refusal);
  await assert.rejects(gate.enter({}), { heldUntil: refusal.heldUntil });
  assert.equal(commentHold(token).until, refusal.heldUntil);
  assert.equal(tickHoldUntil(since, token), null);
  assert.equal(tickLimit(since, [token]), null);
  const tick = { spentFrom: since, token, contentUntil: refusal.heldUntil };
  assert.deepEqual(tickDeadlines([], { ...tick, localTake: assert.fail }), []);
  const [wake] = tickDeadlines([], tick);
  assert.equal(wake.untimed, undefined);
});

test("Actions backs off an untimed content hold even when it ended during the tick", () => {
  const now = START + LIMIT_WAIT_MS;
  const deadlines = tickDeadlines([], { spentFrom: spentMeetings(), token: "actions", contentUntil: START }, now);
  assert.equal(Date.parse(deadlines[0].at), now + RETRY_WAKE_MS);
  const wake = nextWake(deadlines, { now, firedBy: { kind: "rate-limit", step: 1 } });
  assert.equal(Date.parse(wake.at), now + 2 * RETRY_WAKE_MS);
});

test("a dead holder loses the account's turn", () => {
  const dir = join(holdsDir(), "dead");
  const store = contentHold(ORIGIN, "gone", dir);
  assert.ok(store.take());
  const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".turn")));
  store.leave();
  writeFileSync(file, JSON.stringify({ ...processRecord(), start: "1" }));
  assert.ok(store.take());
  store.leave();
});

test("outside a stage a create keeps one bound, and a failed cleanup never fails a create that landed", async () => {
  const what = "POST repos/o/r/issues/7/comments";
  const dir = holdsDir();
  const turnFile = () => join(dir, readdirSync(dir).find((f) => f.endsWith(".turn")));
  await clocks(async ({ release, now }) => {
    waitOutages();
    const create = (attempt) => withRetry(what, attempt, createAgain(null), { origin: ORIGIN, quota: CORE, gate: contentGate(what, `${ORIGIN}/repos/o/r/issues/7/comments`, "two", true) });
    let sent = 0;
    const refused = create(async () => {
      sent += 1;
      throw answerError(what, 403, new Headers({ "retry-after": "60" }), "{}");
    }).then(() => null, (e) => e);
    while ((await release()) !== null);
    assert.equal(unreachable(await refused), true);
    assert.equal(sent, 2);
    assert.ok(now() - START <= RETRY.maxWaitMs, `${now() - START}`);
    resetNetwork();

    contentHold(ORIGIN, "two").refused(now(), 1, now() - 1);
    const landed = create(async () => {
      const turn = turnFile();
      rmSync(turn);
      mkdirSync(turn);
      return { id: 9 };
    });
    while ((await release()) !== null);
    assert.deepEqual(await landed, { id: 9 });
  });
});
