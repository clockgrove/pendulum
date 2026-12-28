// The decisions of the harness-start, github-fails and answer-summary scenarios (bench/lib/<the scenario>.mjs). Plain values.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { endingAtWrite } from "../lib/answer-summary.mjs";
import { failingOnce } from "../lib/github-fails.mjs";
import { startRead } from "../lib/harness-start.mjs";

const got = {
  expect: { word: "a1", nested: "part-b2", skill: "bench-c3" },
  handed: { PENDULUM_IN: "/h/in", PENDULUM_CI: "/h/ci" },
  seen: { PENDULUM_IN: { dir: "/h/in" }, PENDULUM_CI: { dir: "/h/ci" }, PENDULUM_ISSUE: {} },
  answer: { word: "a1", nested: ["part-b2/AGENTS.md"], skills: ["pendulum:bench-c3"] },
  tools: 1,
};

test("harness-start names what Pendulum handed over and the agent did not get, against the launch's own list", () => {
  assert.deepEqual(startRead(got), { missing: [] });
  assert.equal(startRead({ ...got, seen: { PENDULUM_IN: {} } }).missing.length, 2);
  assert.equal(startRead({ ...got, answer: { word: "", nested: ["src/AGENTS.md"], skills: [] } }).missing.length, 3);
  assert.equal(startRead({ ...got, error: "refusing to start" }).missing.length, 1);
});

test("harness-start takes no answer for a pass that proves nothing: no credential, a refused run, an agent that looked for itself", () => {
  for (const f of [{ noCredential: true }, { refused: "HTTP 401", error: "refused" }, { tools: 0, seen: null }, { tools: 3 }]) assert.ok(startRead({ ...got, ...f }).notExercised);
  // A variable the shell lacks is a fault whatever else the agent did.
  assert.equal(startRead({ ...got, tools: 3, seen: {} }).missing.length, 2);
});

test("github-fails fails one chosen call, sent only when its answer is what is lost, and never one GitHub refused", async () => {
  const sent = [];
  const send = (status) => async (url) => (sent.push(url), new Response("{}", { status }));
  const pick = (method, url) => method === "PATCH" && url === "close";
  const call = (f, url) => f.fetch(url, { method: "PATCH", body: "" }).then((r) => r.status);
  const before = failingOnce(send(200), { pick, when: "before", status: 422 });
  assert.deepEqual([await call(before, "other"), await call(before, "close"), await call(before, "close")], [200, 422, 200]);
  assert.deepEqual(sent.splice(0), ["other", "close"]);
  const after = failingOnce(send(200), { pick, when: "after", status: 422 });
  assert.deepEqual([await call(after, "close"), after.failed(), sent.splice(0)], [422, true, ["close"]]);
  const refused = failingOnce(send(404), { pick, when: "after", status: 422 });
  assert.deepEqual([await call(refused, "close"), refused.failed()], [404, false]);
});

test("answer-summary ends a stage at the first write GitHub took: its answer is lost, nothing later is sent, and a query is no write", async () => {
  const sent = [];
  const f = endingAtWrite(async (url) => (sent.push(url), new Response("{}", { status: url === "refused" ? 404 : 200 })));
  const graphql = (query) => ["https://api.github.com/graphql", { method: "POST", body: JSON.stringify({ query }) }];
  const status = async (url, init) => (await f.fetch(url, init)).status;
  assert.deepEqual([await status("read"), await status(...graphql("query { viewer { login } }")), await status("refused", { method: "POST", body: "{}" }), f.ended()], [200, 200, 404, false]);
  assert.deepEqual([await status(...graphql("mutation { x }")), await status("read"), f.ended(), sent.length], [422, 422, true, 4]);
});
