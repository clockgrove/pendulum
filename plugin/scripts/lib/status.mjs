// `pendulum status` (#652): the repository's open issues as one read-only triage view. Ordinary issues by owner (no
// assignee: "needs an owner", with the evidence; assigned: who, and the open PRs GitHub links to it), the Objectives by
// state, and each parent's GitHub sub-issues with their progress, the blocked children by number and link with the
// reason Pendulum's own Blocked notice records, and what could not be read as unknown. Reads only, within a call budget
// (report.mjs Budget), through the GitHub client (github.mjs rest and graphql: retries, rate limits, outages). It writes
// nothing, starts nothing and judges no issue ready: admission stays the pendulum-file skill's explicit Start a draft.
// Issue titles and notice text are untrusted: printed as one plain line each, never followed.

import { Budget, BudgetStop, githubReads, pagedReads } from "./report.mjs";
import { drive } from "./steps.mjs";
import { STATE_LABELS, blockCauseOf, setSelf } from "./logic.mjs";
import { pendulumOwn } from "./finish-card.mjs";
import { DRAFT_LABEL } from "./stop.mjs";
import { LOCAL_LABEL } from "./local.mjs";
import { issueTypesOf, metaOf, metaProblems } from "./issue-meta.mjs";

/** The view's JSON schema: its name and major version. */
export const STATUS_SCHEMA = "pendulum-status/1";
/** The default ceiling on GitHub API calls (`--max-calls`). */
export const STATUS_MAX_CALLS = 100;
/** Where an ordinary issue goes to become an Objective: an explicit step, never this view's. */
export const ADMISSION = "the pendulum-file skill, Start a draft (plugin/skills/pendulum-file/reference.md#start-a-draft)";
/** Issues per linked-PR query (one GraphQL call each). */
const LINK_BATCH = 50;

const names = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);
/** Untrusted text as one plain line: control, bidi-override and zero-width characters and line breaks become spaces, clipped. */
export const plain = (s, max = 200) => {
  const t = String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const repoOfUrl = (url, fallback) => /\/repos\/([^/]+\/[^/]+)$/.exec(String(url || ""))?.[1] ?? fallback;
const httpWhy = (e) => (e?.status ? `HTTP ${e.status}` : plain(e?.message, 80) || "read failed");
/**
 * Whether a failed read is GitHub refusing it for this token (REST 403 or 404, GraphQL NOT_FOUND or FORBIDDEN on every
 * error), which the view shows as unknown. Anything else (an outage, a rate limit, a transport failure, a budget stop)
 * is rethrown, as report.mjs does: the view is never printed as if complete.
 */
const refused = (e) =>
  !(e instanceof BudgetStop) && !e?.rateLimited && !e?.transport && (e?.status === 403 || e?.status === 404 || (e?.status === 0 && Array.isArray(e?.body?.errors) && e.body.errors.length > 0 && e.body.errors.every((x) => x?.type === "NOT_FOUND" || x?.type === "FORBIDDEN")));

/** An open issue's Pendulum state as its label shows it (the projection reconcile.mjs draws; this view decides nothing): Draft, its state label's, or Queued; closed: Done. */
const objectiveState = (i) => (i.state === "closed" ? "Done" : names(i).includes(DRAFT_LABEL) ? "Draft" : (STATE_LABELS[names(i).find((n) => STATE_LABELS[n])] ?? "Queued"));

/** Whether an issue is an Objective: it carries `objectiveLabel`, or the Draft label. */
const objectiveBy = (objectiveLabel) => (i) => names(i).includes(objectiveLabel) || names(i).includes(DRAFT_LABEL);

/**
 * The view's rows from the open issues (`open`, pull requests left out): the Objectives (`objectiveLabel` or the Draft
 * label) by state and route; each ordinary issue assigned (who) or needing an owner, with that evidence and nothing
 * more (never ready on it), its linked PRs still unknown (null); and each parent with sub-issues, its children not yet
 * read. `ordinary`: the ordinary issues' numbers, in order; `blocked`: the Blocked Objectives' rows, by `repo#number`,
 * whose reason the caller reads.
 */
export function statusRows(open, { repoFull, objectiveLabel = "pendulum:objective" }) {
  const isObjective = objectiveBy(objectiveLabel);
  const rows = { needsOwner: [], assigned: [], objectives: [], parents: [], ordinary: [], blocked: new Map() };
  const row = (i) => ({ number: i.number, title: plain(i.title), url: i.html_url, labels: names(i) });
  for (const i of open) {
    if (isObjective(i)) {
      const o = { ...row(i), state: objectiveState(i), route: names(i).includes(LOCAL_LABEL) ? "local" : "action", blockedReason: null };
      rows.objectives.push(o);
      if (o.state === "Blocked") rows.blocked.set(`${repoFull}#${i.number}`, { repo: repoFull, number: i.number, rows: [o] });
    } else {
      rows.ordinary.push(i.number);
      const assignees = (i.assignees || []).map((a) => a.login);
      const r = { ...row(i), assignees, linkedPrs: null };
      if (assignees.length) rows.assigned.push(r);
      // No assignee: needs an owner, and nothing more; never ready on that evidence.
      else rows.needsOwner.push({ ...r, evidence: ["no assignee", `no ${objectiveLabel} label`] });
    }
  }
  for (const p of open.filter((i) => i.sub_issues_summary?.total > 0)) {
    const s = p.sub_issues_summary;
    rows.parents.push({ ...row(p), owner: isObjective(p) ? "pendulum" : (p.assignees || []).map((a) => a.login), total: s.total, completed: s.completed ?? null, children: [], blocked: [], unknown: s.total, unknownWhy: "not read (call budget)" });
  }
  return rows;
}

/**
 * The open issues (`open`) whose metadata is not whole (#918): no issue type where the owner has issue types (`types`;
 * null: not read, so only the priority is checked), or not exactly one priority label. Each with what it lacks.
 */
export function metaRows(open, types) {
  const out = [];
  for (const i of open) {
    const lacks = metaProblems(types ? metaOf(i) : { labels: i.labels }, types ?? []);
    if (lacks.length) out.push({ number: i.number, title: plain(i.title), url: i.html_url, lacks });
  }
  return out;
}

/** The open PRs GitHub links to issue `n` (closing references) in a linked-PR query's data `d`, or null when it gave none. */
export function linkedPrsOf(d, n) {
  const nodes = d?.repository?.[`i${n}`]?.closedByPullRequestsReferences?.nodes;
  return Array.isArray(nodes) ? nodes.filter((x) => x?.state === "OPEN").map((x) => ({ number: x.number, url: x.url, draft: !!x.isDraft })) : null;
}

/**
 * A parent's sub-issues as read (`kids`) into its row `p`: each child with its kind and Pendulum state, the Blocked ones
 * also in `p.blocked` and in `blocked` (by `repo#number`, whose reason the caller reads); and what GitHub's summary
 * counts that the list did not give (another repository's issue this token cannot read, say) as unknown.
 */
export function subIssueChildren(p, kids, { repoFull, objectiveLabel = "pendulum:objective", blocked = new Map() }) {
  const isObjective = objectiveBy(objectiveLabel);
  for (const k of kids) {
    const kidRepo = repoOfUrl(k.repository_url, repoFull);
    const objective = isObjective(k);
    const c = { number: k.number, repo: kidRepo, title: plain(k.title), url: k.html_url, state: k.state, kind: objective ? "objective" : "ordinary", pendulumState: objective ? objectiveState(k) : null, assignees: (k.assignees || []).map((a) => a.login), blockedReason: null };
    p.children.push(c);
    if (c.pendulumState === "Blocked") {
      p.blocked.push(c);
      const key = `${kidRepo}#${k.number}`;
      if (!blocked.has(key)) blocked.set(key, { repo: kidRepo, number: k.number, rows: [] });
      blocked.get(key).rows.push(c);
    }
  }
  p.unknown = Math.max(0, p.total - p.children.length);
  p.unknownWhy = p.unknown ? "counted by GitHub, not readable with this token" : null;
  return p;
}

/**
 * Blocked Objective `number`'s reason from its `comments`: the newest Blocked notice of Pendulum's own (`own`), never
 * anyone else's paste, as {stage, cause, text, url}; null when there is none.
 */
export function blockedReasonOf(comments, number, own) {
  const notice = comments.filter((c) => own(c) && String(c.body || "").startsWith(`<!-- pendulum:${number}:blocked:`)).at(-1);
  const line = notice && /^Blocked \(([^)\n]*)\): ([^\n]*)/m.exec(notice.body);
  return line ? { stage: plain(line[1], 40), cause: blockCauseOf(notice.body), text: plain(line[2], 300), url: notice.html_url ?? null } : null;
}

/**
 * Read the view of `repo` ({owner, name, full}) within `maxCalls` GitHub calls: `token`, `appId` (Pendulum's App, whose
 * notices count as Pendulum's own beside the token's login), `objectiveLabel`. A call budget stop keeps what was read
 * and leaves the rest unknown (`stoppedAt`). Every request is a GET or a GraphQL query: statusReads' steps, made on
 * GitHub (report.mjs githubReads).
 */
export function readStatus(repo, { token, ...o } = {}) {
  return drive(statusReads(repo, o), githubReads(repo, { token }));
}

/**
 * readStatus's reads as steps (steps.mjs): each yields the read it needs next (`read`: user, issues, linked, sub-issues,
 * comments; with its `path`, or a linked-PR query's `query` and `variables`). Returns readStatus's view.
 */
export function* statusReads(repo, { appId = null, objectiveLabel = "pendulum:objective", maxCalls = STATUS_MAX_CALLS, log = () => {} } = {}) {
  const budget = new Budget(maxCalls, log, "pendulum status");
  const view = { schema: STATUS_SCHEMA, repo: repo.full, needsOwner: [], assigned: [], objectives: [], parents: [], incomplete: [], admission: ADMISSION, unknown: [], issuesRead: false, stoppedAt: null, calls: 0 };
  let blocked = new Map();
  try {
    // Pendulum's own login, so its Blocked notices are told from a paste; a failed read leaves only the App's.
    budget.take("user");
    try {
      const u = yield { read: "user", path: "user" };
      if (u?.login) setSelf(u.type === "Bot" && !u.login.endsWith("[bot]") ? `${u.login}[bot]` : u.login);
    } catch (e) {
      if (!refused(e)) throw e;
      view.unknown.push(`the token's own login (${httpWhy(e)}): only notices through Pendulum's App count as Pendulum's`);
    }
    // The owner's issue types, so an issue without one is named: none for a user account (404).
    budget.take("issue types");
    let types = null;
    try {
      types = issueTypesOf(yield { read: "issue-types", path: `orgs/${repo.owner}/issue-types` });
    } catch (e) {
      if (e?.status === 404) types = [];
      else if (!refused(e)) throw e;
      else view.unknown.push(`the owner's issue types (${httpWhy(e)}): only the priority label is checked`);
    }
    // The open issues: a stop partway keeps the pages read (`into`), and the view says the list is incomplete.
    const listed = [];
    let stop = null;
    try {
      yield* pagedReads(`repos/${repo.full}/issues?state=open`, budget, "issues", { into: listed, read: { read: "issues" } });
    } catch (e) {
      if (!(e instanceof BudgetStop)) throw e;
      stop = e;
    }
    view.issuesRead = !stop;
    const open = listed.filter((i) => !i.pull_request);
    const rows = statusRows(open, { repoFull: repo.full, objectiveLabel });
    for (const k of ["needsOwner", "assigned", "objectives"]) view[k].push(...rows[k]);
    view.incomplete.push(...metaRows(open, types));
    blocked = rows.blocked;
    const prs = new Map(rows.ordinary.map((n) => [n, null]));
    if (open.some((i) => !i.sub_issues_summary)) view.unknown.push("sub-issues of the issues GitHub gave no sub-issue summary for");
    view.parents.push(...rows.parents);
    if (stop) throw stop;
    // The open PRs GitHub links to each ordinary issue (closing references), one GraphQL query per LINK_BATCH issues.
    const numbers = [...prs.keys()];
    for (let at = 0; at < numbers.length; at += LINK_BATCH) {
      const batch = numbers.slice(at, at + LINK_BATCH);
      budget.take("linked prs");
      let d = null;
      try {
        const fields = batch.map((n) => `i${n}: issue(number: ${n}) { closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { nodes { number url isDraft state } } }`).join(" ");
        d = yield { read: "linked", batch, query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`, variables: { owner: repo.owner, name: repo.name } };
      } catch (e) {
        if (!refused(e)) throw e;
        // A refusal of some issues keeps the data GitHub gave for the rest; those it refused stay unknown.
        d = e.body?.data ?? null;
        view.unknown.push(`some linked PRs of ${batch.map((n) => `#${n}`).join(", ")} (${httpWhy(e)})`);
      }
      for (const n of batch) {
        const linked = linkedPrsOf(d, n);
        if (linked) prs.set(n, linked);
      }
      // Set per batch, so a stop at the next batch keeps this one's.
      for (const r of [...view.assigned, ...view.needsOwner]) if (batch.includes(r.number)) r.linkedPrs = prs.get(r.number);
    }
    for (const p of view.parents) {
      let kids;
      try {
        kids = yield* pagedReads(`repos/${repo.full}/issues/${p.number}/sub_issues`, budget, "sub-issues", { read: { read: "sub-issues", issue: p.number } });
      } catch (e) {
        if (!refused(e)) throw e;
        p.unknownWhy = `unreadable (${httpWhy(e)})`;
        continue;
      }
      subIssueChildren(p, kids, { repoFull: repo.full, objectiveLabel, blocked });
    }
    // Each Blocked Objective's reason: the newest Blocked notice of Pendulum's own, never anyone else's.
    const own = pendulumOwn(appId);
    for (const b of blocked.values()) {
      let why = "no Blocked notice of Pendulum's own";
      let reason = null;
      try {
        reason = blockedReasonOf(yield* pagedReads(`repos/${b.repo}/issues/${b.number}/comments`, budget, "comments", { read: { read: "comments", repo: b.repo, issue: b.number } }), b.number, own);
      } catch (e) {
        if (!refused(e)) throw e;
        why = `comments unreadable (${httpWhy(e)})`;
      }
      for (const r of b.rows) r.blockedReason = reason ?? { unknown: why };
    }
  } catch (e) {
    if (!(e instanceof BudgetStop)) throw e;
    view.stoppedAt = e.message;
  }
  for (const r of [...view.objectives, ...view.parents.flatMap((p) => p.blocked)]) if (r.state === "Blocked" || r.pendulumState === "Blocked") r.blockedReason ??= { unknown: "not read (call budget)" };
  // A full first page with no Link header: whether more pages follow cannot be told.
  for (const [path, { what }] of budget.unlinked) view.unknown.push(`${what} past the first page of ${path.replace(/^repos\/[^/]+\/[^/]+\//, "")}: GitHub gave a full page and no Link header`);
  view.calls = budget.made;
  return view;
}

const link = (r) => `#${r.number}${r.url ? ` (${r.url})` : ""}`;
/** Untrusted text as a Markdown code span, fenced with more backticks than any run inside it. */
export const codeSpan = (t) => {
  const text = String(t);
  const fence = "`".repeat(Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return fence.length > 1 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
};
/** The title last on its line, as a code span, so nothing in it reads as the evidence before it. */
const titled = (r) => `; title ${codeSpan(r.title)}`;
const prsText = (prs) => (prs === null ? "linked PRs unknown" : prs.length ? `linked PR ${prs.map((p) => `#${p.number}${p.draft ? " (draft)" : ""} ${p.url}`).join(", ")}` : "no linked PR");
const reasonText = (r) => (r?.unknown ? `reason unknown: ${r.unknown}` : r ? `Blocked (${r.stage}${r.cause ? `, cause ${r.cause}` : ""}): ${codeSpan(r.text)}` : "reason unknown");

/** The view as plain Markdown for a terminal. */
export function renderStatus(v) {
  const out = [`# ${v.repo}: open issues (read-only)`, ""];
  // A section the issue list's stop left incomplete says so, never "None.".
  const section = (rows, line) => {
    for (const r of rows) out.push(line(r));
    if (!v.issuesRead) out.push(`${rows.length ? "- more " : ""}unknown (not read: ${v.stoppedAt ?? "the issue list"})`);
    else if (!rows.length) out.push("None.");
  };
  out.push("## Needs an owner", "");
  section(v.needsOwner, (r) => `- ${link(r)}: needs an owner (${r.evidence.join("; ")}; ${prsText(r.linkedPrs)})${titled(r)}`);
  out.push("", `Not a claim that any is ready. To hand one to Pendulum: ${v.admission}.`, "", "## Assigned", "");
  section(v.assigned, (r) => `- ${link(r)}: assigned to ${r.assignees.join(", ")}; ${prsText(r.linkedPrs)}${titled(r)}`);
  out.push("", "## Missing type or priority", "");
  section(v.incomplete, (r) => `- ${link(r)}: needs ${r.lacks.join("; ")}${titled(r)}`);
  out.push("", "## Objectives", "");
  section(v.objectives, (o) => `- ${link(o)}: ${o.state}, ${o.route}${o.state === "Blocked" ? `; ${reasonText(o.blockedReason)}` : ""}${titled(o)}`);
  out.push("", "## Parents", "");
  section(v.parents, (p) => {
    const lines = [`- ${link(p)}: ${p.completed ?? "unknown"} of ${p.total} sub-issues done; ${p.blocked.length} blocked${titled(p)}`];
    for (const c of p.children) {
      const ref = c.repo === v.repo ? `#${c.number}` : `${c.repo}#${c.number}`;
      const what = c.kind === "objective" ? `Objective, ${c.pendulumState}` : `${c.state}, ${c.assignees.length ? `assigned to ${c.assignees.join(", ")}` : "no assignee"}`;
      lines.push(`  - ${ref} (${c.url}): ${what}${c.pendulumState === "Blocked" ? `; ${reasonText(c.blockedReason)}` : ""}${titled(c)}`);
    }
    if (p.unknown) lines.push(`  - ${p.unknown} sub-issue(s) unknown: ${p.unknownWhy}`);
    return lines.join("\n");
  });
  if (v.unknown.length) out.push("", "## Unknown", "", ...v.unknown.map((u) => `- ${u}`));
  if (v.stoppedAt) out.push("", `Partial: ${v.stoppedAt}; a higher --max-calls reads the rest.`);
  out.push("", `${v.calls} GitHub calls, no writes.`, "");
  return out.join("\n");
}
