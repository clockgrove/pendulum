// #1783: local mode's reads through the Pendulum App: which reads it answers, and when the login is asked instead.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppReader, READS, setAppReader } from "../scripts/lib/app-reads.mjs";
import { readerMinter } from "../scripts/lib/app-token.mjs";
import { callPurpose, callsLine, checkRuns, graphql, noteCall, readKey, relationsSteps, rest, tokenLacks } from "../scripts/lib/github.mjs";
import { setWriters } from "../scripts/lib/logic.mjs";
import { sameMoment } from "../scripts/lib/moment.mjs";
import { OUTAGE, resetNetwork, waitOutages } from "../scripts/lib/network.mjs";

const API = "https://api.github.test";
const HOUR = 60 * 60_000;
const START = Date.parse("2026-12-27T00:00:00Z");

/** A reader on a clock of its own, whose mints are `app-1`, `app-2`..., each an hour long. */
function readerAt(mint = null) {
  const at = { now: START, minted: 0, stale: [] };
  const given = async ({ stale }) => {
    at.stale.push(stale);
    return { token: `app-${(at.minted += 1)}`, mintedAt: at.now, expiresAt: new Date(at.now + HOUR).toISOString() };
  };
  const reader = new AppReader({ repo: "Acme/App", login: () => "login", mint: mint ?? given, now: () => at.now, note: () => {} });
  const ask = (path, answer, { token = "login" } = {}) => {
    const url = `${API}/${path}`;
    const sent = [];
    return reader
      .ask({ url, kind: callPurpose(url), token, limitedUntil: (e) => e.resetAt, settlingMs: 5_000 }, async (t) => {
        sent.push(t);
        if (answer instanceof Error) throw answer;
        return answer;
      })
      .then((got) => ({ got, sent }));
  };
  return { reader, at, ask };
}
const refusal = (status, more = {}) => Object.assign(new Error(String(status)), { status, ...more });

test("the App answers the listed reads of its own repository; one that names authors only once the writers are known; every other stays with the login", () => {
  const { reader } = readerAt();
  const answers = (path) => reader.answers(`${API}/${path}`, callPurpose(`${API}/${path}`));
  const sha = "a".repeat(40);
  const same = [`repos/acme/app/commits/${sha}/check-runs?per_page=100`, "repos/acme/app/contents/src/a.js?ref=main", "repos/acme/app/actions/runs/5/jobs"];
  assert.deepEqual(same.map(answers), [true, true, true]);
  assert.equal(answers("repos/acme/other/contents/a.js"), false, "another repository");
  assert.equal(answers("repos/acme/app/issues/5/comments"), false);
  setWriters("acme/app", ["ann"]);
  assert.equal(answers("repos/acme/app/issues/5/comments"), true);
  const kept = ["user", "repos/acme/app", "repos/acme/app/issues?state=open", "repos/acme/app/issues/5/dependencies/blocked_by", "repos/acme/app/pulls/5", "repos/acme/app/collaborators/ann/permission", "repos/acme/app/actions/jobs/5/logs", "repos/acme/app/something/new"];
  assert.deepEqual(kept.filter(answers), []);
  assert.ok(Object.values(READS).every((how) => typeof how === "object" || how.length > 0), "each kept read says why");
});

test("a read the App is refused goes to the login, and is not asked of the App again with that token: a 404 for its path, a 403 for its kind", async () => {
  const { reader, at, ask } = readerAt();
  await reader.renew();
  assert.deepEqual(await ask("repos/acme/app/contents/a", "text"), { got: { value: "text" }, sent: ["app-1"] });
  assert.equal((await ask("repos/acme/app/contents/gone", refusal(404))).got, null);
  assert.deepEqual((await ask("repos/acme/app/contents/gone", "text")).sent, []);
  assert.deepEqual((await ask("repos/acme/app/contents/a", "text")).sent, ["app-1"]);
  await ask("repos/acme/app/actions/runs/1", refusal(403));
  assert.deepEqual((await ask("repos/acme/app/actions/runs/2", {})).sent, []);
  assert.deepEqual((await ask("repos/acme/app/contents/a", "text", { token: "notice" })).sent, [], "a call with another token is that token's");
  await assert.rejects(ask("repos/acme/app/contents/a", refusal(502)), { status: 502 });
  at.now += HOUR;
  assert.deepEqual((await ask("repos/acme/app/contents/gone", "text")).sent, [], "expired: the login reads, and never waits for the new one");
  await reader.renewing;
  assert.deepEqual((await ask("repos/acme/app/contents/gone", "text")).sent, ["app-2"], "a new token may see more");
});

test("the App's limit used up holds the App's reads of that quota alone, until its reset", async () => {
  const { reader, at, ask } = readerAt();
  await reader.renew();
  assert.equal((await ask("repos/acme/app/commits", refusal(403, { rateLimited: true, resetAt: START + 60_000 }))).got, null);
  assert.deepEqual((await ask("repos/acme/app/contents/a", "text")).sent, []);
  assert.deepEqual((await ask("graphql", {})).sent, ["app-1"]);
  at.now = START + 60_000;
  assert.deepEqual((await ask("repos/acme/app/commits", [])).sent, ["app-1"]);
});

test("a 401 has the token replaced, unless GitHub may still be handing it round; a mint that fails is not asked for at every read", async () => {
  const { reader, at, ask } = readerAt();
  await reader.renew();
  await ask("repos/acme/app/commits", refusal(401));
  assert.deepEqual((await ask("repos/acme/app/commits", [])).sent, ["app-1"]);
  at.now += 5_000;
  await ask("repos/acme/app/commits", refusal(401));
  await reader.renewing;
  assert.deepEqual([at.stale, (await ask("repos/acme/app/commits", [])).sent], [[null, "app-1"], ["app-2"]]);
  let tries = 0;
  const none = readerAt(async () => {
    tries += 1;
    throw new Error("suspended");
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await none.ask("repos/acme/app/commits", [])).got, null);
    await none.reader.renewing;
  }
  assert.equal(tries, 1);
});

test("a stage's host hands on the loop's reader token while it lasts", async () => {
  const held = { token: "app-1", mintedAt: 1, expiresAt: new Date(Date.now() + HOUR).toISOString() };
  assert.equal(await readerMinter({ owner: "acme", repo: "app" }, held)(), held);
});

test("the App's tokens are one reader: one page kept, one limit in the calls line", async () => {
  const { reader } = readerAt();
  await reader.renew();
  await reader.renew("app-1");
  setAppReader(reader);
  try {
    assert.equal(readKey("u", { token: "app-1" }), readKey("u", { token: "app-2" }));
    const calls = { by: new Map(), left: new Map(), limits: new Map() };
    const headers = (n) => new Headers({ "x-ratelimit-remaining": String(n), "x-ratelimit-resource": "core" });
    noteCall(calls, "repo", 200, headers(9), "t");
    for (const [status, token] of [[200, "app-1"], [200, "app-2"], [304, "app-2"]]) noteCall(calls, "commits", status, headers(7), token);
    assert.deepEqual([...calls.limits], [["core@e3b98a", 1], ["core@app", 2]]);
    assert.equal(callsLine({ ...calls, since: START }, START + HOUR), "GitHub calls in the last 60 min: 3 counted (3 core, 0 GraphQL), 1 answered 304 (not counted): commits 2 (+1 304), repo 1; on each limit: core@app 2, core@e3b98a 1; quota left: core@e3b98a 9, core@app 7");
  } finally {
    setAppReader(null);
  }
});

test("blockers the App may have left out: an issue whose answer has another count than its listing is read apart", () => {
  const steps = relationsSteps([1, 2].map((number) => ({ number, node_id: `I${number}`, issue_dependencies_summary: { total_blocked_by: 1 } })), { counted: true });
  steps.next();
  const blocker = { id: "B", number: 9, state: "OPEN", repository: { nameWithOwner: "acme/app" } };
  steps.next([{ id: "I1", blockedBy: { totalCount: 1, nodes: [blocker] } }, { id: "I2", blockedBy: { totalCount: 0, nodes: [] } }]);
  const end = steps.next([{ id: "B", labels: { totalCount: 0, nodes: [] } }]);
  assert.deepEqual([...end.value.keys()], [1]);
});

test("a read the App makes, given to a login that may not make it: a failed read, not what the login lacks, unless the App may not either", async () => {
  const { reader } = readerAt();
  await reader.renew();
  const sha = "b".repeat(40);
  const answers = { "app-1": 403, login: 403 };
  const spent = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil((Date.now() + HOUR) / 1000)), "x-ratelimit-resource": "core" };
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const app = String(new Headers(init.headers).get("authorization")).endsWith("app-1");
    const status = answers[app ? "app-1" : "login"];
    return new Response(JSON.stringify({ message: "no" }), { status, headers: app && answers.limited ? spent : { "x-accepted-github-permissions": "checks=read" } });
  };
  setAppReader(reader);
  try {
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    answers.limited = true;
    await assert.rejects(checkRuns(repo, sha, { token: "login", noRateWait: true }), { status: 403 });
    assert.equal(tokenLacks(repo, "login").checks, false);
    reader.held.clear();
    answers.limited = false;
    await assert.rejects(checkRuns(repo, sha, { token: "login", noRateWait: true }));
    assert.equal(tokenLacks(repo, "login").checks, true);
  } finally {
    globalThis.fetch = real;
    setAppReader(null);
  }
});

test("in a moment a read the App may answer is asked once, whoever answers it, and each caller gets an answer of its own", async () => {
  const { reader } = readerAt();
  await reader.renew();
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => {
    sent += 1;
    return new Response(JSON.stringify([{ name: "bug" }]), { status: 200 });
  };
  setAppReader(reader);
  try {
    const read = () => rest("repos/acme/app/labels", { token: "login" });
    await sameMoment(async () => {
      const [one, two] = await Promise.all([read(), read()]);
      one[0].name = "changed";
      assert.deepEqual([two, await read(), sent], [[{ name: "bug" }], [{ name: "bug" }], 1]);
    });
    await read();
    assert.equal(sent, 2);
  } finally {
    globalThis.fetch = real;
    setAppReader(null);
  }
});

test("#1893: a comment's edit through GraphQL answers with the whole comment, and with that quota spent it goes through REST at once", async () => {
  const real = globalThis.fetch;
  const sent = [];
  const waits = [];
  const sleep = OUTAGE.sleep;
  const left = { core: 100, graphql: 4000 };
  const comment = { id: 42, node_id: "IC_42", issue_url: `${API}/repos/acme/app/issues/7`, html_url: "https://github.com/acme/app/issues/7#issuecomment-42", user: { login: "ann", type: "User" }, body: "before", updated_at: "2026-12-29T11:00:00Z" };
  globalThis.fetch = async (url, init) => {
    const resource = String(url).endsWith("/graphql") ? "graphql" : "core";
    const method = init?.method ?? "GET";
    // Which limit is spent is read too, for free.
    if (!String(url).endsWith("/rate_limit")) sent.push(`${method} ${resource}`);
    const headers = { "x-ratelimit-resource": resource, "x-ratelimit-remaining": String(left[resource]), "x-ratelimit-reset": String(Math.ceil((Date.now() + HOUR) / 1000)) };
    const body = init?.body ? JSON.parse(init.body) : null;
    if (resource === "core") return new Response(JSON.stringify(method === "GET" ? [comment] : { ...comment, body: body.body }), { status: 200, headers });
    if (left.graphql === 0) return new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }), { status: 200, headers });
    return new Response(JSON.stringify({ data: { updateIssueComment: { issueComment: { body: body.variables.body, updatedAt: "2026-12-29T11:05:00Z" } }, viewer: { login: "ann" } } }), { status: 200, headers });
  };
  const edit = (body) => rest("repos/acme/app/issues/comments/42", { token: "edits", method: "PATCH", body: { body } });
  try {
    await rest("repos/acme/app/issues/7/comments", { token: "edits" });
    await graphql("query { viewer { login } }", {}, { token: "edits" });
    sent.length = 0;
    assert.deepEqual(await edit("after"), { ...comment, body: "after", updated_at: "2026-12-29T11:05:00Z" });
    assert.deepEqual(sent, ["POST graphql"]);
    // Others spent it since this process last read it: a stage, which waits outages out, does not wait for its reset.
    waitOutages();
    OUTAGE.sleep = async (ms) => {
      waits.push(ms);
      throw new Error("waited for the reset");
    };
    left.graphql = 0;
    sent.length = 0;
    assert.equal((await edit("again")).body, "again");
    assert.deepEqual(sent, ["POST graphql", "PATCH core"]);
    assert.deepEqual(waits, []);
  } finally {
    globalThis.fetch = real;
    OUTAGE.sleep = sleep;
    resetNetwork();
  }
});
