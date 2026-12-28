import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REFUSED_PROBE, after401, tokenMiss, tokenStep } from "../scripts/local.mjs";
import { RETRY, againFor, answerError, commentCreate, createAgain, goneOnRetry, graphqlError, isMutation, landedComment, repeatable, transientError, transportError, withRetry } from "../scripts/lib/github.mjs";
import { gitTransport, openOutbox, pushOutage, refusedPushLog } from "../scripts/lib/outbox.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { unreachable } from "../scripts/lib/network.mjs";

// #168: a transient GitHub or git transport failure is retried within a bound; a create is never duplicated; a
// refusal is never retried; a 401 under serve stops new work and names the token's source. GitHub's answers are plain
// values here (answerError, graphqlError, transportError); what GitHub itself does is proven on the scratch repository.

/** The retry clock, faked: waits are recorded and pass at once, and `now` moves by them. */
function fakeClock() {
  const waits = [];
  let t = 1_000_000;
  const saved = { sleep: RETRY.sleep, now: RETRY.now, random: RETRY.random };
  // The middle of the jitter: Pendulum's own backoffs come out unspread, a wait GitHub asked for 15% longer.
  RETRY.random = () => 0.5;
  RETRY.sleep = async (ms) => {
    waits.push(ms);
    t += ms;
  };
  RETRY.now = () => t;
  return { waits, now: () => t, restore: () => Object.assign(RETRY, saved) };
}

/** The log lines written while `fn` runs (inputs.mjs log writes to stdout). */
async function logged(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...more) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...more));
  try {
    await fn();
  } finally {
    process.stdout.write = write;
  }
  return lines.join("");
}

/** GitHub's failed answer to `what`: its status, JSON body and headers. */
const answer = (what, status, body, headers = {}) => answerError(what, status, new Headers(headers), JSON.stringify(body));
/** A fetch that got no answer (undici's `fetch failed` with its cause's code). */
const fetchFailed = (what, code) => transportError(what, Object.assign(new TypeError("fetch failed"), { cause: { code } }));

/**
 * withRetry over `tries`, one per try: an error the try fails with, else the value it answers. Returns {value} or
 * {error}, with `sent` (the tries made), `waits` and the log.
 */
async function retried(what, tries, again = async () => true) {
  const clock = fakeClock();
  let sent = 0;
  let out;
  try {
    const log = await logged(async () => {
      out = await withRetry(what, async (n) => {
        sent += 1;
        if (tries[n - 1] instanceof Error) throw tries[n - 1];
        return tries[n - 1];
      }, again).then((value) => ({ value }), (error) => ({ error }));
    });
    return { ...out, sent, waits: clock.waits, log };
  } finally {
    clock.restore();
  }
}

test("rest: a read that fails twice (a 502, a dropped connection) is answered on the third try, each retry logged once", async () => {
  const what = "GET repos/o/r/issues/7";
  // What GitHub and the connection said carries a token here: no log line repeats it.
  const dropped = transportError(what, Object.assign(new TypeError("fetch failed: Bearer ghs_secretvalue123"), { cause: { code: "ECONNRESET" } }));
  const r = await retried(what, [answer(what, 502, { message: "Bad Gateway for ghs_secretvalue123" }), dropped, { number: 7 }]);
  assert.deepEqual(r.value, { number: 7 });
  assert.equal(r.sent, 3);
  assert.deepEqual(r.waits, [2000, 4000]);
  const lines = r.log.split("\n").filter((l) => /GitHub GET/.test(l));
  assert.equal(lines.length, 2);
  assert.match(lines[0], /GET repos\/o\/r\/issues\/7: HTTP 502; try 2 of 4/);
  assert.match(lines[1], /network \(ECONNRESET\); try 3 of 4/);
  assert.ok(!r.log.includes("ghs_secretvalue123"), "no token in any line");
});

test("rest: an idempotent write (PATCH, DELETE) is retried; a DELETE whose retry finds nothing is done; a refusal is not retried", async () => {
  assert.equal(repeatable("PATCH", "repos/o/r/issues/comments/1"), true);
  assert.equal(repeatable("DELETE", "repos/o/r/issues/7/labels/x"), true);
  assert.equal(repeatable("POST", "repos/o/r/issues/7/labels"), true, "labels add to the ones it has");
  assert.equal(repeatable("PUT", "repos/o/r/pulls/5/merge"), false, "a merge is an action");
  assert.equal(repeatable("PUT", "repos/o/r/pulls/5/update-branch"), false);
  assert.equal(repeatable("POST", "repos/o/r/issues/7/comments"), false, "a create");
  assert.equal(goneOnRetry("DELETE", 404, true), true, "the first try removed it");
  assert.equal(goneOnRetry("DELETE", 404, false), false);
  assert.equal(goneOnRetry("GET", 404, true), false);
  const what = "PATCH repos/o/r/issues/comments/1";
  const patched = await retried(what, [answer(what, 503, { message: "Service Unavailable" }), { id: 1 }]);
  assert.deepEqual([patched.value, patched.sent], [{ id: 1 }, 2]);
  const refusal = answer("GET repos/o/r/issues/7", 422, { message: "Validation Failed" });
  assert.equal(transientError(refusal), false);
  const refused = await retried("GET repos/o/r/issues/7", [refusal, {}]);
  assert.deepEqual([refused.error?.status, refused.sent, refused.waits], [422, 1, []]);
});

test("rest: a create is never sent twice when it may have landed; it goes again only when it provably did not, or the caller's check finds it absent", async () => {
  // A 502 after the review was made (it landed, the answer was lost), with no check for it: not retried.
  const review = "POST repos/o/r/pulls/1/reviews";
  const lost = await retried(review, [answer(review, 502, { message: "Bad Gateway" }), { id: 1 }], createAgain(null));
  assert.deepEqual([lost.error?.status, lost.sent, lost.waits], [502, 1, []]);
  // Refused before connecting: it never left, so it goes again.
  const comment = "POST repos/o/r/issues/2/comments";
  const unsent = await retried(comment, [fetchFailed(comment, "ECONNREFUSED"), { id: 2 }], createAgain(null));
  assert.deepEqual([unsent.value, unsent.waits], [{ id: 2 }, [2000]]);
  // A secondary rate limit turned it away: GitHub's Retry-After, spread only upward.
  const limited = answer(comment, 403, { message: "You have exceeded a secondary rate limit" }, { "retry-after": "7" });
  assert.deepEqual([limited.rateLimited, limited.waitMs], [true, 7000]);
  const turned = await retried(comment, [limited, { id: 3 }], createAgain(null));
  assert.deepEqual([turned.value, turned.waits], [{ id: 3 }, [8050]]);
  // A 502 with the caller's check: a find ends the call with it, no find sends again, a check that fails gives up.
  const gateway = answer(comment, 502, { message: "Bad Gateway" });
  assert.deepEqual(await createAgain(async () => "four")(gateway), { value: "four" });
  assert.equal(await createAgain(async () => null)(gateway), true);
  assert.equal(await createAgain(async () => Promise.reject(new Error("read failed")))(gateway), false);
  assert.equal(createAgain(async () => null).reads(gateway), true, "the check reads first, after RETRY.gatewayMs");
  // #1338: after any 5xx too, so a create GitHub made is in its list by the time the check reads it.
  const failed = await retried(review, [answer(review, 500, { message: "Server Error" }), { id: 5 }], createAgain(async () => null));
  assert.deepEqual([failed.value, failed.waits], [{ id: 5 }, [RETRY.gatewayMs]]);
});

test("graphql: a query is retried; a mutation is not resent after a 502, but is after GitHub's RATE_LIMITED refusal", async () => {
  assert.equal(isMutation("query { viewer { login } }"), false);
  assert.equal(isMutation("# a note\nmutation($limited: Boolean) { a }"), true);
  const bad = graphqlError(502, new Headers(), { message: "Bad Gateway" }, '{"message":"Bad Gateway"}');
  const query = await retried("graphql", [bad, { viewer: { login: "x" } }]);
  assert.deepEqual(query.value, { viewer: { login: "x" } });
  const mutation = await retried("graphql", [bad, { ok: true }], createAgain(null));
  assert.deepEqual([mutation.error?.status, mutation.sent], [502, 1]);
  const limited = graphqlError(200, new Headers(), { errors: [{ type: "RATE_LIMITED", message: "slow down" }] }, "");
  assert.deepEqual([limited.rateLimited, limited.unsent], [true, true], "the operation did not run");
  const resent = await retried("graphql", [limited, { ok: true }], createAgain(null));
  assert.deepEqual([resent.value, resent.sent], [{ ok: true }, 2]);
  assert.equal(graphqlError(200, new Headers(), { data: { ok: true } }, ""), null);
});

test("#1836: a GraphQL answer with no data and nothing but a message is GitHub failing, retried as a 500; an error about the request is not", async () => {
  const error = (body) => graphqlError(200, new Headers(), body, "");
  const failed = error({ data: null, errors: [{ message: "any words" }] });
  assert.deepEqual([failed.status, transientError(failed), transientError(error({ errors: [{ message: "any words" }] })), transientError(error({ data: { user: null }, errors: [{ type: "INTERNAL", path: ["user"], message: "any words" }] }))], [500, true, true, true]);
  const query = await retried("graphql", [failed, { ok: true }]);
  assert.deepEqual([query.value, query.sent], [{ ok: true }, 2]);
  const mutation = await retried("graphql", [failed, { ok: true }], createAgain(null));
  assert.deepEqual([mutation.error?.status, mutation.sent], [500, 1], "it may have been done");
  const asked = graphqlError(200, new Headers({ "retry-after": "60" }), { data: null, errors: [{ message: "m" }] }, "");
  assert.deepEqual([asked.waitMs, asked.unsent], [60_000, undefined], "GitHub's own ask for a wait");
  const about = [
    { errors: [{ message: "m", locations: [{ line: 1, column: 6 }] }] },
    { errors: [{ message: "m", path: ["query", "nope"], extensions: { code: "undefinedField" } }] },
    { data: null, errors: [{ message: "m", type: "FORBIDDEN" }] },
    { data: null, errors: [{ message: "m" }, { message: "m", type: "NOT_FOUND" }] },
    { data: { a: 1 }, errors: [{ message: "m" }] },
    { data: { a: null, b: null }, errors: [{ message: "m", type: "INTERNAL" }, { message: "m", type: "NOT_FOUND" }] },
  ];
  assert.deepEqual(about.map((body) => transientError(error(body))), about.map(() => false));
});

// #353: a 5xx on a state write is retried like a network error, and a write that is no create is safe to send again.

test("#353: a comment GitHub answers 500 is looked for before it is sent again: found, it is not posted twice; absent, it is posted once more", async () => {
  const made = [{ id: 101, body: "handed to review  \r\n", user: { login: "pendulum[bot]" } }];
  assert.deepEqual(landedComment(made, "handed to review"), made[0], "the same text, line ends and trailing blanks aside");
  assert.equal(landedComment([{ id: 102, body: "another" }], "handed to review"), null);
  assert.equal(landedComment(null, "handed to review"), null);
  const what = "POST repos/o/r/issues/1/comments";
  const found = await retried(what, [answer(what, 500, { message: "Server Error" }), { id: 999 }], createAgain(async () => landedComment(made, "handed to review")));
  assert.deepEqual([found.error, found.sent], [undefined, 1], "not posted twice");
  assert.deepEqual(Object.getOwnPropertySymbols(found.value).map((k) => found.value[k]), [made[0]], "the found comment is the answer");
  const absent = await retried(what, [answer(what, 500, { message: "Server Error" }), { id: 102 }], createAgain(async () => landedComment([], "handed to review")));
  assert.deepEqual([absent.value, absent.sent], [{ id: 102 }, 2], "posted once more");
  // Which calls are a comment's create, which rest looks for (commentLanded, landedComment) before it sends one again.
  const api = "https://api.github.test/repos/o/r";
  assert.equal(commentCreate("POST", `${api}/issues/1/comments`, { body: "x" }), true, "an issue's or a PR's comments");
  assert.equal(commentCreate("post", `${api}/issues/12/comments`, { body: "" }), true);
  for (const [method, path, body] of [["PATCH", "issues/1/comments", { body: "x" }], ["POST", "issues/comments/1", { body: "x" }], ["POST", "pulls/1/comments", { body: "x" }], ["POST", "pulls/1/reviews", { body: "x" }], ["POST", "issues/1/labels", { labels: [] }], ["POST", "issues/1/comments", {}]]) {
    assert.equal(commentCreate(method, `${api}/${path}`, body), false, `${method} ${path}`);
  }
  const e500 = answer(what, 500, { message: "Server Error" });
  assert.equal(againFor("POST", "repos/o/r/issues/1/comments", `${api}/issues/1/comments`, { body: "x" }, null, {}).possible(e500), true, "a comment is looked for, then sent again");
  assert.equal(againFor("POST", "repos/o/r/pulls/1/reviews", `${api}/pulls/1/reviews`, { body: "x" }, null, {}).possible(e500), false, "any other create with no check is not");
  assert.deepEqual(await againFor("POST", "repos/o/r/pulls/1/reviews", `${api}/pulls/1/reviews`, { body: "x" }, async () => "found", {})(e500), { value: "found" }, "the caller's own check");
});

// ------------------------------------------------------------------ git

const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function repos() {
  const root = mkdtempSync(join(tmpdir(), "pendulum-retry-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const run = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8", env: { ...process.env, ...quiet } }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, work], { env: { ...process.env, ...quiet } });
  writeFileSync(join(work, "app.txt"), "v1\n");
  run(work, "add", "app.txt");
  run(work, "commit", "-q", "-m", "base");
  run(work, "push", "-q", "origin", "HEAD:main");
  run(work, "checkout", "-q", "-b", "pendulum/1");
  writeFileSync(join(work, "app.txt"), "v2\n");
  run(work, "commit", "-q", "-am", "work");
  return { root, origin, work, run };
}

/** A hook in the origin that drops the connection (kills receive-pack) while the file `drops` still has lines. */
function dropConnection(r, hook, times) {
  const count = join(r.root, `${hook}-drops`);
  writeFileSync(count, "x\n".repeat(times));
  // reference-transaction: only once the ref is written, so the push lands and its answer is lost.
  const read = hook === "reference-transaction" ? '[ "$1" = committed ] || exit 0\ncat >/dev/null\n' : "";
  writeFileSync(join(r.origin, "hooks", hook), `#!/bin/sh\n${read}if [ -s "${count}" ]; then sed -i 1d "${count}"; kill -9 $PPID; sleep 1; exit 1; fi\nexit 0\n`, { mode: 0o755 });
}

const open = (r, more = {}) => openOutbox({ branch: "pendulum/1", defaultBranch: "main", checkout: r.work, remote: r.origin, agentEnv: { ...process.env, ...quiet }, base: r.root, ...more });

test("outbox: a push that landed though its answer was lost is not sent again", async () => {
  const r = repos();
  const clock = fakeClock();
  try {
    const box = await open(r);
    dropConnection(r, "reference-transaction", 1);
    const sends = join(r.root, "sends");
    writeFileSync(join(r.origin, "hooks", "pre-receive"), `#!/bin/sh\necho x >> "${sends}"\n`, { mode: 0o755 });
    assert.equal(await box.push(), true, box.error);
    assert.equal(readFileSync(sends, "utf8"), "x\n", "sent once");
    assert.deepEqual(clock.waits, [2000]);
    assert.equal(r.run(r.origin, "rev-parse", "pendulum/1"), r.run(r.work, "rev-parse", "HEAD"));
    box.close();
  } finally {
    clock.restore();
  }
});

test("outbox: a refused push (a hook's rejection, a rejected ref) goes again within GIT_RETRY, then stands", async () => {
  const r = repos();
  const clock = fakeClock();
  try {
    const box = await open(r);
    writeFileSync(join(r.origin, "hooks", "pre-receive"), "#!/bin/sh\necho declined >&2\nexit 1\n", { mode: 0o755 });
    assert.equal(await box.push(), false);
    assert.match(box.error, /^push rejected: .*remote rejected/);
    assert.deepEqual(clock.waits, [2000, 4000, 8000], "retried, then refused: a path's remote has no host to probe");
    box.close();
  } finally {
    clock.restore();
  }
});

test("#670: a refused push logs GitHub's message (the ref's reason and its remote: lines, secrets redacted) on the outbox's own path, which the review stage's push takes", async () => {
  // GitHub's refusal as git prints it, a plain value: the porcelain line with its reason, and GitHub's remote: lines.
  holdSecrets(["s3cret-value-670"]);
  try {
    const gh013 = { code: 1, stdout: "To https://github.com/o/r.git\n!\trefs/heads/incoming:refs/heads/pendulum/1\t[remote rejected] (push declined due to repository rule violations)\nDone\n", stderr: "remote: error: GH013: Repository rule violations found (s3cret-value-670)\nremote: - Cannot update this protected ref.\n" };
    const line = refusedPushLog("pendulum/1", gh013);
    assert.equal(line, "git push of refs/heads/pendulum/1 refused (exit 1): !\trefs/heads/incoming:refs/heads/pendulum/1\t[remote rejected] (push declined due to repository rule violations) | remote: error: GH013: Repository rule violations found (***) | remote: - Cannot update this protected ref.");
    // Redacted before it is cut: a secret across the cut leaves no part of it.
    const long = refusedPushLog("pendulum/1", { code: 1, stdout: "", stderr: `${"x".repeat(1990)}s3cret-value-670` });
    assert.ok(!long.includes("s3cret"), long.slice(-40));
    assert.equal(refusedPushLog("pendulum/1", { code: 128, stdout: "Done\n", stderr: "" }), "git push of refs/heads/pendulum/1 refused (exit 128): git printed nothing");
  } finally {
    dropHeldSecrets();
  }
  // On the outbox's own path, a refusal that outlasts its retries (a hook's) is logged so, secrets redacted.
  const r = repos();
  const clock = fakeClock();
  holdSecrets(["s3cret-value-670"]);
  try {
    const box = await open(r);
    writeFileSync(join(r.origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'declined (s3cret-value-670)' >&2\nexit 1\n", { mode: 0o755 });
    const log = await logged(async () => assert.equal(await box.push(), false));
    assert.match(box.error, /its message is in (this machine's|the job) log$/);
    assert.match(log, /git push of refs\/heads\/pendulum\/1 refused \(exit 1\): .*refs\/heads\/pendulum\/1\t\[remote rejected\] \(pre-receive hook declined\)/);
    assert.match(log, /remote: declined \(\*\*\*\)/);
    assert.ok(!log.includes("s3cret-value-670"));
    assert.deepEqual(clock.waits, [2000, 4000, 8000]);
    box.close();
  } finally {
    dropHeldSecrets();
    clock.restore();
  }
});

test("#820: GitHub's refusal on the ref goes again whatever its reason; past the tries a probe decides outage or refusal", () => {
  // The ref's porcelain line as git prints GitHub's answer, a plain value.
  const ref = "refs/heads/pendulum/1";
  const rejected = (why) => ({ code: 1, stdout: `To https://github.com/o/r.git\n!\trefs/heads/incoming:${ref}\t[remote rejected] (${why})\nDone\n`, stderr: "" });
  const rule = rejected("push declined due to repository rule violations");
  for (const r of [rejected("failed"), rejected("Internal Server Error"), rule]) assert.equal(gitTransport(r, ref), true, r.stdout);
  // The tries spent: GitHub not answering the probe is an outage; GitHub answering lets the refusal stand (a Block).
  const down = { origin: "https://github.com", code: "ECONNREFUSED" };
  assert.equal(pushOutage(rejected("failed"), ref, down), down);
  assert.equal(pushOutage(rule, ref, null), null);
});

test("#965 gitTransport: a failure goes again within the bound unless the push's porcelain line for the ref answered; git's words are never read", () => {
  const fail = (stderr, stdout = "") => ({ code: 128, stdout, stderr });
  // An HTTP 4xx in curl's words is no answer Pendulum reads: the bounded retries, then GitHub's probe, decide.
  assert.equal(gitTransport(fail("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403")), true);
  // The push's porcelain status for the ref: git's own [rejected] is an answer; [remote failure] is none.
  assert.equal(gitTransport(fail("", "To o\n!\trefs/heads/incoming:refs/heads/f\t[rejected] (stale info)\nDone\n"), "refs/heads/f"), false);
  assert.equal(gitTransport(fail("", "To o\n!\trefs/heads/incoming:refs/heads/f\t[remote failure] (remote failed to report status)\nDone\n"), "refs/heads/f"), true);
  assert.equal(gitTransport({ code: null, stdout: "", stderr: "", timedOut: true }), false, "a command Pendulum timed out is not sent again");
});

test("#1338: a mirror fetch whose transfer is cut on every try, the remote answering, ends the stage on the remote host's outage, not a crash", { timeout: 60_000 }, async () => {
  const r = repos();
  const clock = fakeClock();
  try {
    const box = await open(r, { networkOrigin: "https://github.test" });
    // The default branch moves on with a pack to send, and the mirror's transfer of it is cut short ("early EOF").
    writeFileSync(join(r.work, "media.bin"), randomBytes(64 * 1024));
    r.run(r.work, "checkout", "-q", "main");
    r.run(r.work, "add", "media.bin");
    r.run(r.work, "commit", "-q", "-m", "media");
    r.run(r.work, "push", "-q", "origin", "HEAD:main");
    const cut = join(r.root, "cut-upload-pack");
    writeFileSync(cut, '#!/bin/sh\ngit-upload-pack "$@" | head -c 1200\n', { mode: 0o755 });
    r.run(box.mirror, "config", "remote.origin.uploadpack", cut);
    const e = await box.refresh().then(() => assert.fail("fetched"), (x) => x);
    assert.deepEqual(clock.waits, [2000, 4000, 8000], "every try, then no more");
    assert.ok(unreachable(e), e.message);
    assert.deepEqual({ origin: e.origin, code: e.code, endpoint: e.endpoint }, { origin: "https://github.test", code: "git exit 128", endpoint: "git fetch" });
    box.close();
  } finally {
    clock.restore();
  }
});

// ------------------------------------------------------------------ serve and a 401

const AT = 1_000_000;
const PROBE_AT = AT + REFUSED_PROBE.ms;

test("serve: a 401 on the local token stops new work and names its source; a renewed token in that source resumes it", () => {
  assert.equal(after401(false, true), "refused", "GitHub refused it on the re-check: no new work");
  const refused = { refused: "github_pat_old", tried: null, againAt: Infinity, probeAt: PROBE_AT };
  assert.equal(tokenStep({ ...refused, now: "github_pat_old", at: AT }), "wait");
  assert.equal(tokenStep({ ...refused, now: "github_pat_old", at: PROBE_AT }), "probe", "the refused token, once a minute");
  assert.equal(tokenStep({ ...refused, now: null, at: PROBE_AT }), "wait", "no token in its source");
  assert.equal(tokenStep({ ...refused, now: "github_pat_new", at: AT }), "check", "a renewed token, at once");
});

test("#659: serve: a 401 GitHub takes back on the re-check runs the tick's dispatch again, once", () => {
  assert.equal(after401(true, true), "rerun");
  assert.equal(after401(true, false), "failed", "a second 401 fails the tick");
  assert.equal(after401(true, true, true), "failed", "not while serve stops");
  assert.equal(after401(null, true), "failed", "no 401, or no answer to the re-check");
});

test("#421: serve: a new token whose write check GitHub's rate limit turned away is checked again a minute later, and taken once it passes", () => {
  const before = { refused: "github_pat_old", now: "github_pat_new", tried: null, againAt: Infinity, probeAt: PROBE_AT };
  assert.equal(tokenStep({ ...before, at: AT }), "check");
  // Its check could not tell (checkToken's `again`): tried, and checked again a minute after, not before.
  const unclear = { ...before, ...tokenMiss(before, { again: true }, AT) };
  assert.deepEqual([unclear.tried, unclear.againAt], ["github_pat_new", AT + REFUSED_PROBE.ms]);
  assert.equal(tokenStep({ ...unclear, at: AT + 30_000 }), "wait");
  assert.equal(tokenStep({ ...unclear, at: AT + REFUSED_PROBE.ms }), "check");
  // One its check refused is not checked again until its source gives another.
  const refused = { ...before, ...tokenMiss(before, { again: false }, AT) };
  assert.equal(refused.againAt, Infinity);
  assert.equal(tokenStep({ ...refused, at: AT + 60 * 60_000 }), "wait");
  assert.equal(tokenStep({ ...refused, now: "github_pat_newer", at: AT }), "check");
  // A tick that only probed the refused token changes neither.
  const probed = { ...before, now: "github_pat_old", tried: "github_pat_new", againAt: AT };
  assert.deepEqual(tokenMiss(probed, null, AT + 1), { tried: "github_pat_new", againAt: AT });
});
