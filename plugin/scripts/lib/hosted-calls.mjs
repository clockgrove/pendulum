// The hosted controller's own GitHub client, separate from a local loop's hourly call counts.
import { createHash } from "node:crypto";
import { writeSync } from "node:fs";
import { dirname } from "node:path";

const digest = (token) => createHash("sha256").update(token).digest("hex");
const quotaFields = ["limit", "used", "remaining", "reset"];
const resources = new Set(["core", "graphql", "search", "code_search", "actions_runner_registration"]);

// Only fixed names enter the log. Even an unknown API route, header or credential is never printed.
function routeFamily(purpose, method) {
  const route = purpose.replace(/^(?:GET|HEAD|POST|PUT|PATCH|DELETE) /, "");
  const family = ["actions/workflows/*/runs", "actions/runs/#/jobs", "actions/runs/#/artifacts"].find((name) => name === route) ?? /^(actions\/(?:artifacts|jobs|runs|workflows)|graphql|rate_limit|issues|pulls|commits|check-runs)(?:\/|$)/.exec(route)?.[1] ?? "other";
  return (["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method) ? method : "OTHER") + " " + family;
}

/** The same response classification for local and hosted counts; a non-304 need not cost a quota unit. */
export function countResponse(counts, status) {
  if (status === 304) counts.free += 1;
  else counts.n += 1;
}

export function hostedCalls(jobToken) {
  const apps = new Set();
  const roles = {};
  return {
    minted(token) {
      if (token) apps.add(digest(token));
    },
    response(purpose, method, status, headers, token) {
      const role = token && token === jobToken ? "job" : token && apps.has(digest(token)) ? "app" : "other";
      const group = roles[role] ??= { routes: {}, quotas: {} };
      const counts = group.routes[routeFamily(purpose, method)] ??= { n: 0, free: 0 };
      countResponse(counts, status);
      const resource = headers.get("x-ratelimit-resource");
      const quota = {};
      for (const key of quotaFields) {
        const text = headers.get("x-ratelimit-" + key);
        if (text !== null && /^\d{1,15}$/.test(text)) quota[key] = Number(text);
      }
      if (Object.keys(quota).length) group.quotas[resources.has(resource) ? resource : "other"] = quota;
    },
    summary() { return roles; },
  };
}

// The composite action sets the role only for its controller steps. An explicit token override is
// unverified. A failed or canceled process that exits normally keeps its original exit status.
const origin = process.env.PENDULUM_HOSTED_TOKEN_SOURCE;
const defaultToken = origin === "job" ? process.env.PENDULUM_INPUT_GITHUB_TOKEN : origin === "job-env" ? process.env.GITHUB_TOKEN : null;
const controller = process.argv[1] && dirname(process.argv[1]) === dirname(import.meta.dirname);
export const hosted = controller && ["job", "job-env", "override"].includes(origin)
  ? hostedCalls(defaultToken)
  : null;
if (hosted) process.once("exit", () => {
  try { writeSync(2, "[pendulum] Hosted GitHub HTTP responses " + JSON.stringify(hosted.summary()) + "\n"); }
  catch { /* A closed runner log must not change the controller's exit. */ }
});
