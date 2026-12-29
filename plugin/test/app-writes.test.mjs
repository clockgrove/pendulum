import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppReader, setAppReader } from "../scripts/lib/app-reads.mjs";
import { RENEW_BEFORE_MS, noticeSteps, stageToken } from "../scripts/lib/app-token.mjs";
import { appCreateSteps, appWriteSteps, callPurpose, contentHeld, contentOpen, landedEdit, noteCall } from "../scripts/lib/github.mjs";
import { contentHold, noteAccount } from "../scripts/lib/content-hold.mjs";
import { RATE_LIMIT_SPENT, githubOrigin } from "../scripts/lib/network.mjs";
import { REVIEW_LABEL, marker } from "../scripts/lib/logic.mjs";
import { restSyncCall } from "../scripts/lib/rest-sync.mjs";

const repo = "acme/work";
const login = () => "person";
const notice = ({ stale } = {}) => ({ token: stale ? "replacement" : "issues", botId: 81 });
const writer = (cues = () => []) => new AppReader({ repo, login, notice, appId: 8, variable: () => 8, cues, note: () => {} });
const issue = `https://api.github.test/repos/${repo}/issues`;
const comment = `${issue}/comments/19`;
const edit = callPurpose(comment, "PATCH");
const labels = `${issue}/3/labels`;
const comments = new Map([[19, { issue_url: `${issue}/3` }], [20, { issue_url: `${issue}/4` }]]);
const target = (app, method, url, body, opts) => app.writeTarget(url, callPurpose(url, method), body, comments, opts);
const goes = (...args) => target(...args) !== null;

test("the App edits and deletes existing issue comments", () => {
  const app = writer();
  assert.ok(goes(app, "PATCH", comment));
  assert.ok(goes(app, "DELETE", comment));
});

const post = (app, n, body, opts) => target(app, "POST", `${issue}/${n}/comments`, { body }, opts);

test("the App posts a marker on its own issue only", () => {
  const app = writer();
  const body = marker(3, "plan");
  assert.equal(post(app, 3, body), 3);
  assert.equal(post(app, 4, body), null);
  assert.equal(post(app, 3, "text"), null);
  assert.equal(post(app, 3, `text\n${body}`), null);
  assert.equal(post(app, 3, body, { person: true }), null);
});

test("a different repository App cannot authorize this writer", () => {
  const app = new AppReader({ repo, login, notice, appId: 8, variable: () => 9 });
  assert.equal(post(app, 3, marker(3, "lease")), null);
});

test("a mention can use the notice App without record authorization", () => {
  const app = new AppReader({ repo, login, notice, appId: 8, compatible: () => false });
  assert.equal(post(app, 3, marker(3, "question"), { ping: true }), 3);
});

test("a permission refusal hands a create to the login", () => {
  const steps = appCreateSteps(writer(), 3);
  assert.ok(steps.next().value.post);
  assert.ok(steps.throw({ status: 403 }).value.login);
});

test("a create that spends the installation quota and the next create use the login", () => {
  const app = writer();
  const steps = appCreateSteps(app, 3);
  steps.next();
  const resetAt = app.now() + RENEW_BEFORE_MS;
  assert.ok(steps.throw({ status: 403, rateLimited: true, code: RATE_LIMIT_SPENT, resetAt }).value.login);
  assert.equal(app.held.get("core"), resetAt);
  assert.ok(appCreateSteps(app, 4).next().value.login);
  assert.equal(app.posts(), false);
});

test("a create held for content never changes author", () => {
  const steps = appCreateSteps(writer(), 3);
  steps.next();
  const limit = { status: 403, code: RATE_LIMIT_SPENT, heldUntil: 100 };
  assert.throws(() => steps.throw(limit), (e) => e === limit);
});

test("a failed bot lookup keeps the token and the next mint supplies the stage host", () => {
  const app = {};
  const minted = { token: "issues", appSlug: "test" };
  const first = noticeSteps(app, minted);
  first.next();
  assert.equal(first.throw({ status: 503 }).value.token, minted.token);
  const next = noticeSteps(app, minted);
  next.next();
  next.next({ type: "Bot", id: 81 });
  assert.equal(noticeSteps({ ...app }, minted).next().value.botId, 81);
});

test("a stage receives the bot account with its issues token", () => {
  const minted = notice();
  assert.equal(stageToken(minted).botId, minted.botId);
});

test("after a mint, a pick and a lease wait on the bot account alone", async (t) => {
  const app = writer();
  setAppReader(app);
  t.after(() => setAppReader(null));
  const { token } = await app.notice();
  const now = Date.now();
  const origin = githubOrigin();
  noteAccount(origin, login(), 82);
  const { until } = contentHold(origin, token).refused(now, null, now);
  await app.notice({ stale: token });
  assert.equal(contentHeld(null, login), until);
  const path = `repos/${repo}/issues/3/comments`;
  await assert.rejects(contentOpen(path, { token: login }, now), { heldUntil: until });
  app.notePull({ number: 3, pull_request: {}, url: `${issue}/3` });
  assert.equal(contentHeld(path, login), null);
});

test("a display batch goes to the App only if every label is for display", () => {
  const app = writer();
  const display = ["pendulum:active", "pendulum:building", "pendulum:running", "pendulum:after:12"];
  assert.ok(goes(app, "POST", labels, { labels: display }));
  assert.equal(goes(app, "POST", labels, { labels: [...display, "pendulum:other"] }), false);
});

test("a label used to start a red fix needs a person's event even if it also displays state", () => {
  const label = "pendulum:blocked";
  assert.equal(goes(writer(() => [label]), "POST", labels, { labels: [label] }), false);
});

test("the App removes an encoded after-label and leaves the review cue to the login", () => {
  const app = writer();
  const off = (label) => goes(app, "DELETE", `${labels}/${encodeURIComponent(label)}`);
  assert.ok(off("pendulum:after:acme-lib-1"));
  assert.equal(off(REVIEW_LABEL), false);
});

test("a refused comment moves every write on its number alone to the login across token changes", async () => {
  const app = writer();
  const { token } = await app.notice();
  const steps = appWriteSteps(app, target(app, "PATCH", comment), { id: 19 });
  steps.next();
  assert.ok(steps.throw({ status: 403 }).value.login);
  await app.notice({ stale: token });
  assert.equal(goes(app, "POST", labels, { labels: ["pendulum:active"] }), false);
  assert.ok(goes(app, "PATCH", `${issue}/comments/20`));
});

test("a GraphQL permission refusal also retires the REST edit", () => {
  const app = writer();
  const steps = appWriteSteps(app, 3, { id: 19, node: "IC_19" }, new Map([["core@app", 3], ["graphql@app", 7]]));
  steps.next();
  assert.ok(steps.throw({ status: 0, body: { errors: [{ type: "FORBIDDEN" }] } }).value.login);
  assert.equal(goes(app, "PATCH", comment), false);
});

test("a failed GraphQL edit goes through REST with the same App", () => {
  const steps = appWriteSteps(writer(), 3, { id: 19, node: "IC_19" }, new Map([["core@app", 3], ["graphql@app", 7]]));
  assert.equal(steps.next().value.resource, "graphql");
  assert.equal(steps.throw({ status: 502 }).value.resource, "core");
});

test("a failed issues token leaves writes with the login until renewal is due", async () => {
  let now = 0;
  const app = new AppReader({ repo, login, now: () => now, notice: () => Promise.reject({ status: 502 }) });
  await assert.rejects(app.notice(), { status: 502 });
  assert.equal(goes(app, "PATCH", comment), false);
  now += RENEW_BEFORE_MS;
  assert.ok(goes(app, "PATCH", comment));
});

test("a notice asks for the App's token right after a failed one, and one that comes ends the pause", async () => {
  const answers = [() => Promise.reject({ status: 502 }), async () => ({ token: "issues", expiresAt: new Date(RENEW_BEFORE_MS * 3).toISOString() })];
  const app = new AppReader({ repo, login, now: () => 0, notice: () => answers.shift()() });
  await assert.rejects(app.notice(), { status: 502 });
  assert.equal((await app.notice()).token, "issues");
  assert.ok(goes(app, "PATCH", comment));
});

test("the calls line counts writes by identity and shares the installation's quotas across tokens", async () => {
  const app = writer();
  await app.notice();
  app.tokens.add("reader");
  setAppReader(app);
  try {
    const calls = { by: new Map(), left: new Map(), writes: new Map() };
    const left = (n) => new Headers({ "x-ratelimit-remaining": String(n) });
    noteCall(calls, "graphql", 200, left(9), "reader");
    noteCall(calls, edit, 200, left(4), "issues", true);
    noteCall(calls, "POST issues/#/comments", 201, left(20), login(), true);
    assert.equal(calls.left.get("core@app"), 4);
    assert.equal(calls.writes.get("app"), 1);
    assert.equal(calls.writes.get("login"), 1);
  } finally {
    setAppReader(null);
  }
});

test("an edit chooses the fuller App quota and uses the login when both quotas refuse", () => {
  const app = writer();
  const steps = appWriteSteps(app, 3, { id: 19, node: "IC_19" }, new Map([["core@app", 4], ["graphql@app", 9]]));
  assert.equal(steps.next().value.resource, "graphql");
  assert.equal(steps.throw({ status: 0, rateLimited: true }).value.resource, "core");
  assert.ok(steps.throw({ status: 429, rateLimited: true }).value.login);
  assert.equal(app.denied.size, 0);
});

test("a cut connection never hands the write to the other identity", () => {
  const steps = appWriteSteps(writer(), 3, { id: 19 });
  steps.next();
  const lost = { transport: true, status: 0 };
  assert.throws(() => steps.throw(lost), (e) => e === lost);
});

test("only the exact body settles a pending edit", () => {
  const found = { id: 19, body: "a" };
  assert.equal(landedEdit(found, found.body), found);
  assert.equal(landedEdit(found, "b"), null);
});

test("a stopped stage passes the cached issues token to the thread for its last edit", async () => {
  const app = writer();
  await app.notice();
  setAppReader(app);
  try {
    const call = restSyncCall(`repos/${repo}/issues/comments/19`, { method: "PATCH", token: login });
    assert.equal(call.app?.writer.token, "issues");
  } finally {
    setAppReader(null);
  }
});
