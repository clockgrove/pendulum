import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppReader, setAppReader } from "../scripts/lib/app-reads.mjs";
import { RENEW_BEFORE_MS } from "../scripts/lib/app-token.mjs";
import { appWriteSteps, callPurpose, landedEdit, noteCall } from "../scripts/lib/github.mjs";
import { REVIEW_LABEL } from "../scripts/lib/logic.mjs";
import { restSyncCall } from "../scripts/lib/rest-sync.mjs";

const repo = "acme/work";
const login = () => "person";
const notice = ({ stale } = {}) => ({ token: stale ? "replacement" : "issues" });
const writer = (cues = () => []) => new AppReader({ repo, login, notice, cues, note: () => {} });
const issue = `https://api.github.test/repos/${repo}/issues`;
const comment = `${issue}/comments/19`;
const edit = callPurpose(comment, "PATCH");
const labels = `${issue}/3/labels`;
const comments = new Map([[19, { issue_url: `${issue}/3` }], [20, { issue_url: `${issue}/4` }]]);
const target = (app, method, url, body) => app.writeTarget(url, callPurpose(url, method), body, comments);
const goes = (...args) => target(...args) !== null;

test("the App edits and deletes existing issue comments, while the login creates them", () => {
  const app = writer();
  assert.ok(goes(app, "PATCH", comment));
  assert.ok(goes(app, "DELETE", comment));
  assert.equal(goes(app, "POST", `${issue}/3/comments`), false);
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
