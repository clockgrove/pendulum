// An in-memory GitHub for a test that drives a whole pass (the dispatcher's tick) over several ticks: the real code
// reads, decides and writes through `fetch`, which answers from a world given as data and applies each write to it. The
// world is plain JSON-able values (`worldOf`), so a recorded run's facts can be the fixture. A test names the calls
// GitHub fails (`faults`), moves the clock between ticks (`at`) and reads the world and the calls made (`calls`) after.
// Only the routes a pass uses are answered; any other is a 501 kept in `unhandled`, which a test asserts is empty.
import { exitRecord, exitsBody, leaseBody } from "../scripts/lib/reconcile.mjs";

const iso = (ms) => new Date(ms).toISOString();
const BOT = { login: "pendulum[bot]", type: "Bot", id: 1 };

/**
 * A world from its facts: `repo` ("o/r"), `now` (ISO), `self` (the login the token acts as), `writers` (logins that can
 * push), `issues` (`{number, title, labels: [names], state, comments: [{user, body, at}], events: [{event, label,
 * actor, at}]}`), `pulls` (`{number, issue, head sha, draft, state, merged, labels, mergeable_state, queued,
 * timeline}`, its branch `pendulum/<issue>`), `runs` (workflow runs) and `faults` (`{method, path, op, status, times}`:
 * the next `times` calls of `method` whose path matches `path` (a RegExp source), or GraphQL calls naming the field
 * `op`, answer `status`).
 */
export function worldOf({ repo = "o/r", now = new Date().toISOString(), self = BOT, writers = ["mara"], issues = [], pulls = [], runs = [], faults = [] } = {}) {
  let id = 1000;
  const world = { repo, now: Date.parse(now), self, writers, defaultBranch: "main", issues: [], pulls: [], runs, faults: faults.map((f) => ({ times: 1, ...f })), calls: [], unhandled: [], nextId: () => (id += 1) };
  for (const i of issues) {
    world.issues.push({
      number: i.number,
      title: i.title ?? `Objective ${i.number}`,
      body: i.body ?? "",
      state: i.state ?? "open",
      state_reason: null,
      closed_at: i.closed_at ?? null,
      user: i.user ?? { login: writers[0], type: "User" },
      labels: [...(i.labels ?? ["pendulum:objective"])],
      created_at: i.created_at ?? iso(world.now - 3600_000),
      updated_at: i.updated_at ?? iso(world.now - 60_000),
      blockedBy: i.blockedBy ?? [],
      comments: (i.comments ?? []).map((c) => ({ id: world.nextId(), user: c.user ?? self, body: c.body, created_at: c.at ?? iso(world.now - 60_000), updated_at: c.at ?? iso(world.now - 60_000) })),
      events: (i.events ?? []).map((e) => ({ id: world.nextId(), event: e.event, label: e.label ? { name: e.label } : undefined, actor: e.actor ?? { login: writers[0], type: "User" }, created_at: e.at ?? iso(world.now - 3600_000) })),
    });
  }
  for (const p of pulls) {
    world.pulls.push({
      number: p.number,
      issue: p.issue,
      node_id: `PR_${p.number}`,
      title: p.title ?? `PR ${p.number}`,
      body: p.body ?? `Closes #${p.issue}`,
      state: p.merged ? "closed" : (p.state ?? "open"),
      draft: !!p.draft,
      merged: !!p.merged,
      merged_at: p.merged ? (p.merged_at ?? iso(world.now - 60_000)) : null,
      mergeable_state: p.mergeable_state ?? "clean",
      labels: [...(p.labels ?? [])],
      sha: p.head ?? "a".repeat(40),
      queued: !!p.queued,
      user: p.user ?? self,
      created_at: p.created_at ?? iso(world.now - 1800_000),
      updated_at: p.updated_at ?? iso(world.now - 60_000),
      timeline: p.timeline ?? [],
    });
  }
  return world;
}

/** An exit-records comment (`{user, body, at}`) of `issue` holding `records` (reconcile.mjs exitRecord fields, each with its `at`). */
export const exitsComment = (issue, records, at) => ({ body: exitsBody(issue, records.map((r) => ({ ...exitRecord(r), at: r.at })), { env: {} }), at });
/** A lease comment of `issue` (reconcile.mjs leaseBody): `{holder, route, action, since, renewed (ms)}`. */
export const leaseComment = (issue, lease, at) => ({ body: leaseBody(issue, lease), at });

const label = (name) => ({ name, color: "ededed", description: "" });
const issueJson = (w, i) => ({ ...i, id: i.number, node_id: `I_${i.number}`, html_url: `https://github.com/${w.repo}/issues/${i.number}`, labels: i.labels.map(label), comments: i.comments.length, events: undefined, blockedBy: undefined, assignees: [], issue_dependencies_summary: { blocked_by: i.blockedBy.length, total_blocked_by: i.blockedBy.length, blocking: 0, total_blocking: 0 } });
const pullJson = (w, p) => {
  const [owner] = w.repo.split("/");
  const repo = { id: 1, full_name: w.repo, owner: { login: owner } };
  return { ...p, id: p.number, html_url: `https://github.com/${w.repo}/pull/${p.number}`, labels: p.labels.map(label), head: { ref: `pendulum/${p.issue}`, sha: p.sha, repo, label: `${owner}:pendulum/${p.issue}` }, base: { ref: w.defaultBranch, sha: "b".repeat(40), repo }, mergeable: p.mergeable_state !== "dirty", timeline: undefined, issue: undefined, queued: undefined, sha: undefined };
};
const commentJson = (w, n, c) => ({ ...c, node_id: `C_${c.id}`, html_url: `https://github.com/${w.repo}/issues/${n}#issuecomment-${c.id}`, issue_url: `https://api.github.com/repos/${w.repo}/issues/${n}` });

class Answer extends Error {
  constructor(status, body) {
    super(`HTTP ${status}`);
    Object.assign(this, { status, body });
  }
}
const missing = () => new Answer(404, { message: "Not Found" });

/** The answer of one REST call on `w`: its JSON, or an Answer thrown. */
function rest(w, method, path, query, body) {
  const now = iso(w.now);
  const repo = `/repos/${w.repo}`;
  if (path === "/user" || path === "/app") return { ...w.self, slug: "pendulum", id: 1 };
  if (path === "/rate_limit") return { resources: { core: { remaining: 4000, limit: 5000, reset: Math.floor(w.now / 1000) + 3600 } } };
  if (!path.startsWith(repo)) return undefined;
  const rel = path.slice(repo.length);
  const issue = (n) => w.issues.find((i) => i.number === Number(n)) ?? null;
  const pull = (n) => w.pulls.find((p) => p.number === Number(n)) ?? null;
  // A PR is an issue too: its labels and comments are read and written through the issues API.
  const labelled = (n) => issue(n) ?? pull(n);
  const touch = (x) => (x.updated_at = now);
  let m;
  if (rel === "" && method === "GET") return { id: 1, full_name: w.repo, default_branch: w.defaultBranch, private: true, owner: { login: w.repo.split("/")[0], type: "Organization" }, allow_auto_merge: true };
  if (rel === "/collaborators" && method === "GET") return w.writers.map((login) => ({ login, type: "User", permissions: { push: true, admin: false, maintain: false }, role_name: "write" }));
  if ((m = /^\/collaborators\/([^/]+)\/permission$/.exec(rel))) return { permission: w.writers.includes(decodeURIComponent(m[1])) ? "write" : "read", user: { login: decodeURIComponent(m[1]) } };
  if (rel === "/issues" && method === "GET") {
    const wanted = (query.get("labels") ?? "").split(",").filter(Boolean);
    const state = query.get("state") ?? "open";
    const since = query.get("since");
    return w.issues.filter((i) => (state === "all" || i.state === state) && wanted.every((l) => i.labels.includes(l)) && (!since || Date.parse(i.updated_at) >= Date.parse(since))).map((i) => issueJson(w, i));
  }
  if (rel === "/issues/events" && method === "GET") return w.issues.flatMap((i) => i.events.map((e) => ({ ...e, issue: { number: i.number } }))).sort((a, b) => b.id - a.id);
  if (rel === "/issues/comments" && method === "GET") {
    const since = query.get("since");
    return w.issues.flatMap((i) => i.comments.filter((c) => !since || Date.parse(c.updated_at) >= Date.parse(since)).map((c) => commentJson(w, i.number, c)));
  }
  if ((m = /^\/issues\/comments\/(\d+)$/.exec(rel))) {
    const at = w.issues.find((i) => i.comments.some((c) => c.id === Number(m[1])));
    if (!at) throw missing();
    const c = at.comments.find((x) => x.id === Number(m[1]));
    if (method === "DELETE") return void at.comments.splice(at.comments.indexOf(c), 1);
    if (method === "PATCH") Object.assign(c, { body: body.body, updated_at: now });
    return commentJson(w, at.number, c);
  }
  if ((m = /^\/issues\/(\d+)(\/[a-z_/]+)?(?:\/(.+))?$/.exec(rel))) {
    const [, n, sub = "", tail] = m;
    const i = labelled(n);
    if (!i) throw missing();
    const names = (x) => x.labels;
    if (sub === "" && method === "GET") {
      if (!issue(n)) throw missing();
      return issueJson(w, i);
    }
    if (sub === "" && method === "PATCH") {
      if (body.state && body.state !== i.state) Object.assign(i, { state: body.state, state_reason: body.state_reason ?? null, closed_at: body.state === "closed" ? now : null });
      touch(i);
      return issueJson(w, i);
    }
    if (sub === "/comments" && method === "GET") return (i.comments ?? []).map((c) => commentJson(w, i.number, c));
    if (sub === "/comments" && method === "POST") {
      i.comments ??= [];
      const c = { id: w.nextId(), user: w.self, body: body.body, created_at: now, updated_at: now };
      i.comments.push(c);
      touch(i);
      return commentJson(w, i.number, c);
    }
    if (sub === "/events" && method === "GET") return issue(n) ? i.events : i.timeline;
    // GitHub's timeline carries each comment as a `commented` event among the others, oldest first.
    if (sub === "/timeline" && method === "GET") return [...(issue(n) ? i.events : i.timeline), ...(i.comments ?? []).map((c) => ({ ...commentJson(w, i.number, c), event: "commented", actor: c.user }))].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    if (sub === "/labels" && method === "GET") return names(i).map(label);
    if (sub === "/labels" && method === "POST") {
      for (const l of body.labels) if (!names(i).includes(l)) (i.labels.push(l), i.events?.push({ id: w.nextId(), event: "labeled", label: { name: l }, actor: w.self, created_at: now }));
      touch(i);
      return names(i).map(label);
    }
    if (sub === "/labels/" || (sub === "/labels" && tail && method === "DELETE")) {
      const l = decodeURIComponent(tail);
      if (!names(i).includes(l)) throw missing();
      i.labels.splice(i.labels.indexOf(l), 1);
      i.events?.push({ id: w.nextId(), event: "unlabeled", label: { name: l }, actor: w.self, created_at: now });
      touch(i);
      return names(i).map(label);
    }
    if (sub === "/dependencies/blocked_by" && method === "GET") return i.blockedBy.map((b) => issueJson(w, issue(b)));
  }
  if (rel === "/pulls" && method === "GET") {
    const head = (query.get("head") ?? "").split(":")[1];
    const state = query.get("state") ?? "open";
    return w.pulls.filter((p) => (state === "all" || p.state === state) && (!head || `pendulum/${p.issue}` === head)).sort((a, b) => b.number - a.number).map((p) => pullJson(w, p));
  }
  if ((m = /^\/pulls\/(\d+)$/.exec(rel))) {
    const p = pull(m[1]);
    if (!p) throw missing();
    if (method === "PATCH") Object.assign(p, body.state ? { state: body.state } : {}, body.body !== undefined ? { body: body.body } : {}, { updated_at: now });
    return pullJson(w, p);
  }
  if ((m = /^\/git\/(?:ref|refs|matching-refs)\/(.+)$/.exec(rel))) {
    const p = w.pulls.find((x) => `heads/pendulum/${x.issue}` === decodeURIComponent(m[1]) && x.state === "open");
    if (rel.startsWith("/git/matching-refs/")) return [];
    if (!p) throw missing();
    if (method === "DELETE") return undefined;
    return { ref: `refs/${m[1]}`, object: { sha: p.sha, type: "commit" } };
  }
  if ((rel === "/actions/runs" || /^\/actions\/workflows\/[^/]+\/runs$/.test(rel)) && method === "GET") {
    const runs = w.runs.filter((r) => !query.get("status") || r.status === query.get("status"));
    return { total_count: runs.length, workflow_runs: runs };
  }
  if ((m = /^\/actions\/runs\/(\d+)(\/jobs)?$/.exec(rel))) {
    const run = w.runs.find((r) => r.id === Number(m[1]));
    if (!run) throw missing();
    return m[2] ? { total_count: (run.jobs ?? []).length, jobs: run.jobs ?? [] } : run;
  }
  if (/^\/(rulesets|rules\/branches\/.+)$/.test(rel) && method === "GET") return [];
  if (/^\/branches\/[^/]+\/protection/.test(rel)) throw missing();
  if (rel === "/actions/variables" && method === "GET") return { total_count: 0, variables: [] };
  if (rel === "/dispatches" && method === "POST") return undefined;
  return undefined;
}

/** The answer of one GraphQL call on `w`, by the fields its query names: the data, or undefined for one not answered here. */
function graphql(w, query, variables) {
  const pullById = (id) => w.pulls.find((p) => p.node_id === id);
  if (query.includes("convertPullRequestToDraft") || query.includes("markPullRequestReadyForReview")) {
    const p = pullById(variables.id);
    p.draft = query.includes("convertPullRequestToDraft");
    p.updated_at = iso(w.now);
    p.timeline.push({ event: p.draft ? "convert_to_draft" : "ready_for_review", actor: w.self, created_at: iso(w.now) });
    return { [p.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview"]: { pullRequest: { isDraft: p.draft } } };
  }
  if (query.includes("dequeuePullRequest")) {
    pullById(variables.id).queued = false;
    return { dequeuePullRequest: { mergeQueueEntry: null } };
  }
  if (query.includes("mergeQueueEntry") || query.includes("isInMergeQueue")) {
    const p = w.pulls.find((x) => x.number === Number(variables.n ?? variables.number));
    return { repository: { pullRequest: p ? { id: p.node_id, isInMergeQueue: p.queued, mergeQueueEntry: p.queued ? { id: `MQ_${p.number}`, state: "QUEUED", position: 1 } : null } : null, mergeQueue: null } };
  }
  if (query.includes("projectsV2")) return { repository: { id: "R_1", projectsV2: { nodes: [] }, owner: { projectsV2: { nodes: [] } } }, organization: { projectsV2: { nodes: [] } }, user: null };
  if (query.includes("mergeQueue")) return { repository: { mergeQueue: null } };
  return undefined;
}

/**
 * Stand `world` in for GitHub while `fn()` runs: `fetch` answers from it. Each call is kept in `world.calls` as
 * `{method, path, op}` (`op`: a GraphQL call's first field). A fault that matches answers its status and is used up.
 */
export async function onGitHub(world, fn) {
  const saved = { fetch: globalThis.fetch, api: process.env.GITHUB_API_URL, gql: process.env.GITHUB_GRAPHQL_URL };
  const origin = "http://github.memory";
  process.env.GITHUB_API_URL = origin;
  process.env.GITHUB_GRAPHQL_URL = `${origin}/graphql`;
  const answer = (status, data) => new Response(status === 204 || data === undefined ? null : JSON.stringify(data), { status: data === undefined && status === 200 ? 204 : status, headers: { "content-type": "application/json", date: new Date(world.now).toUTCString(), "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000", "x-ratelimit-reset": String(Math.floor(world.now / 1000) + 3600) } });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = String(init.method ?? "GET").toUpperCase();
    const body = init.body ? JSON.parse(init.body) : undefined;
    const gql = url.pathname === "/graphql";
    const op = gql ? (/\{\s*([A-Za-z0-9_]+)/.exec(body.query.replace(/^[^{]*/, ""))?.[1] ?? null) : null;
    world.calls.push({ method, path: url.pathname, ...(op ? { op } : {}) });
    const fault = world.faults.find((f) => f.times > 0 && (f.op ? gql && body.query.includes(f.op) : !gql && (!f.method || f.method === method) && new RegExp(f.path).test(url.pathname)));
    if (fault) {
      fault.times -= 1;
      return answer(fault.status, { message: `fault ${fault.status}` });
    }
    try {
      const data = gql ? graphql(world, body.query, body.variables ?? {}) : rest(world, method, url.pathname, url.searchParams, body);
      if (gql) {
        if (data === undefined) world.unhandled.push(`graphql ${op}`);
        return answer(200, data === undefined ? { errors: [{ type: "NOT_FOUND", message: `no answer for ${op}` }] } : { data });
      }
      if (data === undefined && !(method === "DELETE" || (method === "POST" && url.pathname.endsWith("/dispatches")))) {
        world.unhandled.push(`${method} ${url.pathname}`);
        return answer(501, { message: `memory-github answers no ${method} ${url.pathname}` });
      }
      return answer(method === "POST" && data !== undefined ? 201 : 200, data);
    } catch (e) {
      if (e instanceof Answer) return answer(e.status, e.body);
      throw e;
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [["GITHUB_API_URL", saved.api], ["GITHUB_GRAPHQL_URL", saved.gql]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * One tick of the real dispatcher on `world` (dispatch.mjs dispatch), with the workflow's settings `args` (its input
 * names: max_concurrent, auto_merge, ...). Returns the tick's result. Retries' waits are skipped by the caller (RETRY.sleep).
 */
export async function tick(world, args = {}) {
  const { dispatch } = await import("../scripts/dispatch.mjs");
  const { resolveInputs } = await import("../scripts/lib/inputs.mjs");
  return onGitHub(world, () => dispatch(resolveInputs({ args: { repo: world.repo, ...args }, env: {} }), { token: "t" }));
}
