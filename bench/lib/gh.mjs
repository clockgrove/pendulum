// GitHub REST as Pendulum's own `rest` reads it, with whatever `gh` is logged in as (or GH_TOKEN). Claude's cloud blocks
// GraphQL, so the scorecard is REST only. Every read goes through `api(path)`, which score.mjs swaps for a snapshot
// reader offline, so nothing here is needed to run a test.
import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ReadCache, rest } from "../../plugin/scripts/lib/github.mjs";

const run = promisify(execFile);

/** The pages this process read (rest's `cache`): one that has not changed since is a 304, which GitHub does not count. */
const READS = new ReadCache();

/**
 * One REST GET, parsed. With `paginate`, every page, flattened; an endpoint that wraps its list ({total_count,
 * artifacts}) stays wrapped per page. Throws a GitHubError with the HTTP `status`. `token`: default, the gh login's.
 */
export async function ghApi(path, { paginate = false, token } = {}) {
  const pages = [];
  for (let at = path; at; ) {
    let link = null;
    const page = await rest(at, { token, cache: READS, onLink: (l) => (link = l) });
    if (!paginate) return page;
    pages.push(page);
    at = nextPage(at, page, link);
  }
  return pages.flatMap((page) => (Array.isArray(page) ? page : [page]));
}

/**
 * The page after `page` (read at `path`, with its Link header), or null. A full page is followed even when its Link
 * names none: a 304 answers with the Link kept from before, and the list may have grown past the page since. Not one
 * read by a cursor (`after`), which a page number does not move on from.
 */
export function nextPage(path, page, link) {
  const next = /<([^>]+)>;\s*rel="next"/.exec(link || "")?.[1];
  if (next) return next;
  const list = Array.isArray(page) ? page : Object.values(page ?? {}).find(Array.isArray);
  const query = new URLSearchParams(path.split("?")[1]);
  if (!list || query.has("after") || list.length < (Number(query.get("per_page")) || 30)) return null;
  query.set("page", String((Number(query.get("page")) || 1) + 1));
  return `${path.split("?")[0]}?${query}`;
}

/**
 * The HTTP status of a failed `gh api` call, from the error body GitHub answered with (gh prints it on stdout; with
 * --slurp, as the last page) and its `status` field: 0 when there is no such body (gh never reached GitHub).
 */
export function ghStatus(stdout) {
  let body;
  try {
    body = JSON.parse(String(stdout ?? "").trim());
  } catch {
    return 0;
  }
  if (Array.isArray(body)) body = body.at(-1);
  return Number(body?.status) || 0;
}

/**
 * An Actions artifact's files, unpacked into a new temporary directory by
 * `gh run download` (so nothing beyond gh is needed); returns the directory.
 * `artifact` carries its `name` and `workflow_run` (the run id, or the API's
 * `{ id }` object). Needs a token with `actions: read` on the repository.
 */
export async function downloadArtifact(repoFull, artifact, { token } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-usage-"));
  const env = { ...process.env };
  if (token) env.GH_TOKEN = token;
  const runId = artifact.workflow_run?.id ?? artifact.workflow_run;
  try {
    await run("gh", ["run", "download", String(runId), "-n", artifact.name, "-D", dir, "-R", repoFull], { env, maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return dir;
}

/** The first `name` found under `dir`, walking subdirectories; null when none. */
export function findFile(dir, name) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  if (entries.includes(name) && statSync(join(dir, name)).isFile()) return join(dir, name);
  for (const entry of entries) {
    const sub = join(dir, entry);
    let isDir = false;
    try {
      isDir = statSync(sub).isDirectory();
    } catch {
      // unreadable: skip
    }
    if (!isDir) continue;
    const found = findFile(sub, name);
    if (found) return found;
  }
  return null;
}

export const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** The REST requests the token has left this hour (`rate_limit`, which itself counts against nothing). */
export async function restQuotaLeft({ token } = {}) {
  return (await ghApi("rate_limit", { token }))?.resources?.core?.remaining ?? null;
}

/** One GraphQL query through `gh api graphql`; throws where GraphQL is blocked (Claude's cloud). */
export async function ghGraphql(query, variables = {}, { token } = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(variables)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const env = { ...process.env };
  if (token) env.GH_TOKEN = token;
  const { stdout } = await run("gh", args, { env, maxBuffer: 64 * 1024 * 1024 });
  const data = JSON.parse(stdout);
  if (data.errors?.length) throw new Error(data.errors.map((e) => e.message).join("; "));
  return data.data;
}
