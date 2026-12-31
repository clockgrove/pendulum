// An issue with more events than GitHub shows a fine-grained token or an App (github.mjs issueTimeline): the newest are read too.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { graphqlRefused, issueTimeline, labeledBy } from "../scripts/lib/github.mjs";

const repo = { owner: "o", name: "r", full: "o/r" };
const SHOWN = 310;
const time = (i) => new Date(Date.parse("2031-01-01T00:00:00Z") + Math.floor(i / 2) * 1000).toISOString().replace(".000Z", "Z");
/** A node id as GitHub makes one: its last eight bytes count up. */
const nodeId = (i) => {
  const bytes = Buffer.alloc(12);
  bytes.writeBigUInt64BE(BigInt(9000 + i), 4);
  return `E_${bytes.toString("base64url")}`;
};

/**
 * GitHub's answers for an issue of `total` events, two a second, labels going on and off by turns, with a comment after
 * them all: REST and GraphQL each give only the oldest SHOWN, REST of all kinds, GraphQL of the kinds one list asks for.
 */
function github(t, total, { refuse = false } = {}) {
  const asked = { rest: 0, graphql: 0 };
  const all = Array.from({ length: total }, (_, i) => ({ i, event: i % 2 ? "unlabeled" : "labeled", name: `l${i}` }));
  const actor = { login: "dev", id: 5, type: "User" };
  const events = all.slice(0, SHOWN).map((e) => ({ id: e.i + 1, node_id: nodeId(e.i), url: `https://api.github.com/repos/o/r/issues/events/${e.i + 1}`, event: e.event, created_at: time(e.i), label: { name: e.name }, actor }));
  const timeline = [...events, { id: 1, event: "commented", url: "https://api.github.com/repos/o/r/issues/comments/1", created_at: time(total + 2), user: actor, body: "x" }];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const answer = (data, headers = {}) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json", ...headers } });
    if (!String(url).endsWith("/graphql")) {
      asked.rest += 1;
      const page = Number(new URL(url).searchParams.get("page") ?? 1);
      const next = page * 100 < timeline.length ? { link: `<https://api.github.com/repos/o/r/issues/7/timeline?per_page=100&page=${page + 1}>; rel="next"` } : {};
      return answer(timeline.slice((page - 1) * 100, page * 100), next);
    }
    asked.graphql += 1;
    if (refuse) return answer({ data: null, errors: [{ type: "FORBIDDEN", message: "no" }] });
    const { query } = JSON.parse(init.body);
    const list = (event, type) => {
      const of = all.filter((e) => e.event === event).slice(0, SHOWN);
      const before = new RegExp(`${event}: timelineItems\\(last: 100, before: (null|"(\\d+)")`).exec(query);
      if (!before) return {};
      const end = before[2] ? Number(before[2]) : of.length;
      const start = Math.max(0, end - 100);
      return { [event]: { pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) }, nodes: of.slice(start, end).map((e) => ({ __typename: type, id: nodeId(e.i), createdAt: time(e.i), label: { name: e.name }, actor: { __typename: "User", login: "dev", databaseId: 5 } })) } };
    };
    return answer({ data: { repository: { issueOrPullRequest: { ...list("labeled", "LabeledEvent"), ...list("unlabeled", "UnlabeledEvent") } } } });
  });
  return asked;
}
const names = (events) => events.map((e) => e.label?.name ?? e.event);

test("#1982: events GitHub leaves off a long issue's timeline are read too, each once and in order", async (t) => {
  const asked = github(t, 600);
  assert.deepEqual(names(await issueTimeline(repo, 7, { token: "t" })), [...Array.from({ length: 600 }, (_, i) => `l${i}`), "commented"]);
  assert.deepEqual(asked, { rest: 4, graphql: 2 });
  assert.deepEqual(await labeledBy(repo, 7, "l598", { token: "t" }), { at: time(598), actor: { login: "dev", id: 5, type: "User" } });
});

test("#1982: a shorter issue's timeline costs no further call", async (t) => {
  const asked = github(t, 120);
  assert.equal((await issueTimeline(repo, 7, { token: "t" })).length, 121);
  assert.deepEqual(asked, { rest: 2, graphql: 0 });
});

test("#1982: a long timeline whose rest is refused is unread, not short", async (t) => {
  github(t, 400, { refuse: true });
  await assert.rejects(issueTimeline(repo, 7, { token: "t" }), graphqlRefused);
});
