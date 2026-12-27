// The report tests' reads, answered with GitHub's data as plain values: readReport's own steps (report.mjs
// reportReads, and readStatus's, status.mjs statusReads) are driven by steps.mjs drive, each read they yield answered
// from a world `w` of plain values. Nothing answers an HTTP request: the reader's own order, plans, stops and skips run
// as they do on GitHub. A world (report, report-compare, report-fields, report-proposals) holds:
// - `issues`, `comments` (each with its `issue_url`), `pulls` (newest updated first, as the period's PR list reads);
// - `artifacts`: by name, each artifact as GitHub lists it with the usage `record` its download gives;
// - `permissions`: each author's or labeller's permission by login, or a refusal: 403, or "rate-limited";
// - `timelines` (by issue), `parents` (by issue, its sub-issues;
//   `subIssuesStatus`, a refused read), `linked`
//   (by issue, its linked PRs' nodes), `reviewComments` and `reviews` (by PR, its line comments and its reviews) and `appVariable` (PENDULUM_APP_ID's value, {status} a refusal, or a function of
//   the token reading it);
// - the status view's now line: `blockedBy` (by issue, its blocked-by relations {number, state}), `workflow` (the
//   default branch's pendulum.yml text; none: 404), `maxConcurrent` (the PENDULUM_MAX_CONCURRENT variable; none: 404),
//   `rules` (by branch, its active rules), `checkRuns`, `statuses`, `workflowRuns` (by head sha) and `activity` (by
//   branch ref, its pushes).
import { DEFAULT_MAX_CALLS, buildReport, reportModels, reportReads, reportScope } from "../../scripts/lib/report.mjs";
import { drive } from "../../scripts/lib/steps.mjs";
import { setSelf } from "../../scripts/lib/logic.mjs";
import { parseArgs } from "../../scripts/local.mjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PER_PAGE = 100;
const onIssue = (c, n) => new RegExp(`/issues/${n}$`).test(c.issue_url || "");
const labelled = (i, label) => (i.labels || []).some((l) => String(l?.name ?? l).toLowerCase() === String(label).toLowerCase());
/** GitHub's refusal of a read, as its client throws it. */
export const refusal = (status, more = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

/**
 * The answer to one step from world `w`, as GitHub gives it: a page {data, link} (its Link header naming the next and
 * last pages), a single read's value, or the read's refusal thrown. `login`: the token's own login (null: refused).
 */
export function answerFrom(w, { login = null } = {}) {
  const page = (step, list, wrap = null) => {
    const last = Math.max(1, Math.ceil(list.length / PER_PAGE));
    const at = (k) => step.path.replace(/([?&]page=)\d+/, `$1${k}`);
    const data = list.slice((step.page - 1) * PER_PAGE, step.page * PER_PAGE);
    return { data: wrap ? wrap(data, list.length) : data, link: step.page < last ? `<${at(step.page + 1)}>; rel="next", <${at(last)}>; rel="last"` : null };
  };
  return (step) => {
    switch (step.read) {
      case "user":
        if (!login) throw refusal(401);
        return { login, type: "User" };
      case "variable": {
        const v = typeof w.appVariable === "function" ? w.appVariable(step.token) : w.appVariable;
        if (v && typeof v === "object") throw refusal(v.status, v);
        if (!v) throw refusal(404);
        return { name: "PENDULUM_APP_ID", value: String(v) };
      }
      case "issue": {
        const i = w.issues.find((x) => x.number === step.issue);
        if (!i) throw refusal(404);
        return { ...i, comments: w.comments.filter((c) => onIssue(c, i.number)).length };
      }
      case "issues":
        return page(step, w.issues.filter((i) => (step.label ? labelled(i, step.label) : i.state === "open")));
      case "sub-issues":
        if (w.subIssuesStatus?.[step.issue]) throw refusal(w.subIssuesStatus[step.issue]);
        return page(step, w.issues.filter((i) => (w.parents?.[step.issue] || []).includes(i.number)));
      case "comments":
        return page(step, step.issue === null ? w.comments.filter((c) => !step.since || Date.parse(c.updated_at) >= Date.parse(step.since)) : w.comments.filter((c) => onIssue(c, step.issue)));
      case "pulls":
        return page(step, step.head ? w.pulls.filter((p) => p.head?.ref === step.head) : step.issue === null ? w.pulls : w.pulls.filter((p) => p.head?.ref === `pendulum/${step.issue}`));
      case "review-comments":
        return page(step, w.reviewComments?.[step.pr] ?? []);
      case "reviews":
        return page(step, w.reviews?.[step.pr] ?? []);
      case "permission": {
        const p = w.permissions?.[step.login];
        if (p === "rate-limited") throw refusal(403, { rateLimited: true });
        if (typeof p === "number") throw refusal(p);
        return p ?? null;
      }
      case "pull": {
        const pr = w.pulls.find((x) => `${x.number}` === step.path.split("/").at(-1));
        if (!pr) throw refusal(404);
        return pr;
      }
      case "timeline":
        return page(step, w.timelines?.[step.issue] ?? []);
      case "artifacts":
        return page(step, (w.artifacts?.[step.name] ?? []).map(({ record, ...a }) => a), (artifacts, total) => ({ total_count: total, artifacts }));
      case "download":
        return Object.values(w.artifacts ?? {}).flat().find((a) => a.id === step.artifact.id)?.record ?? null;
      case "issue-types":
        // An organization's issue types; none given reads as a user account's 404.
        if (!w.issueTypes) throw refusal(404);
        return w.issueTypes;
      case "blocked-by":
        return w.blockedBy?.[step.path.match(/issues\/(\d+)\//)[1]] ?? [];
      case "workflow":
        if (w.workflow === undefined) throw refusal(404);
        return { content: Buffer.from(w.workflow).toString("base64") };
      case "setting":
        if (w.maxConcurrent === undefined) throw refusal(404);
        return { name: "PENDULUM_MAX_CONCURRENT", value: String(w.maxConcurrent) };
      case "rules":
        return page(step, w.rules?.[decodeURIComponent(step.path.match(/rules\/branches\/([^?]+)/)[1])] ?? []);
      case "branch":
        return { protection: { enabled: false, required_status_checks: { checks: [], contexts: [] } } };
      case "check-runs":
        return page(step, w.checkRuns?.[step.path.match(/commits\/(\w+)\//)[1]] ?? [], (check_runs, total) => ({ total_count: total, check_runs }));
      case "status":
        return { statuses: w.statuses?.[step.path.match(/commits\/(\w+)\//)[1]] ?? [] };
      case "workflow-runs":
        return page(step, w.workflowRuns?.[step.path.match(/head_sha=(\w+)/)[1]] ?? [], (workflow_runs, total) => ({ total_count: total, workflow_runs }));
      case "activity":
        return w.activity?.[decodeURIComponent(step.path.match(/ref=([^&]+)/)[1])] ?? [];
      case "graphql":
        // A GraphQL query of the view's own (owed hand-overs: the default branch's head, a hand-over's blobs).
        if (!w.graphql) throw refusal(403);
        return w.graphql(step);
      case "standing":
        // No request: the owed hand-over's check (owed.mjs standingRun), on the objects the GraphQL answer gave.
        return w.standing(step);
      case "closed":
        // The Objectives closed inside the Done window (status.mjs closedParentReads).
        return page(step, w.closed ?? []);
      case "linked":
        return { repository: Object.fromEntries(step.batch.map((n) => [`i${n}`, { closedByPullRequestsReferences: { nodes: w.linked?.[n] ?? [] } }])) };
      default:
        throw new Error(`no answer for ${JSON.stringify(step)}`);
    }
  };
}

/** Drive `steps` (a reader's generator) with answers from `w`: {value, steps}, `steps` every read it asked for, in order. */
export async function driveWith(w, steps, { login = null } = {}) {
  const asked = [];
  const answer = answerFrom(w, { login });
  const value = await drive(steps, (step) => {
    asked.push(step);
    return answer(step);
  });
  return { value, steps: asked };
}

/**
 * `pendulum report --json` with the command line `args` over world `w`, as its command builds it (local.mjs
 * reportCommand), the token's own login `login`: {json, read, steps, log}. `now`: the report's time (ms); `localCopy`,
 * `envAppId`, `fallback` (the gh login's token), `checkout` and `cacheDir` (a new one by default) as readReport takes them.
 */
export async function reportOf(w, args, { repo, login, now, localCopy = null, envAppId = null, fallback = null, checkout = null, cacheDir = mkdtempSync(join(tmpdir(), "report-cache-")) }) {
  const f = parseArgs(["report", "--repo", repo.full, "--json", ...args]).flags;
  const by = f.by ? [f.by] : [];
  const log = [];
  try {
    const { value: read, steps } = await driveWith(w, reportReads(repo, reportScope(f, now), { token: "t", fallback, localCopy: f.app ? null : localCopy, maxCalls: f["max-calls"] ?? DEFAULT_MAX_CALLS, appId: f.app ?? null, envAppId, self: f.self ?? [], by, stages: !!f.rates, findings: !!f.findings, checkout, cacheDir, log: (l) => log.push(l) }), { login });
    return { json: JSON.parse(JSON.stringify(buildReport(read, { by, rates: f.rates ? reportModels(f.rates) : null, now: new Date(now).toISOString() }))), read, steps, log };
  } finally {
    setSelf(null);
  }
}
