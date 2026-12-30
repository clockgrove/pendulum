// Workflow files at one ref. The Actions list still decides which paths, names and states each check sees.
import { graphql, readsFor, transientError } from "./github.mjs";
import { parseYaml } from "./yaml.mjs";

const directory = ".github/workflows";
const query = `query($owner: String!, $name: String!, $ref: String!, $path: String!) {
  repository(owner: $owner, name: $name) {
    isEmpty
    head: object(expression: $ref) { oid }
    object(expression: $path) {
      ... on Tree { entries { name object { ... on Blob { text isBinary isTruncated } } } }
    }
  }
}`;

async function workflowTree(read) {
  let repository;
  try {
    ({ repository } = await read());
  } catch (e) {
    // Only an absent path in a successful read is a 404 to the token audit.
    if (e?.status === 0 && e.body?.errors?.some((x) => x.type === "FORBIDDEN")) throw Object.assign(new Error(e.message, { cause: e }), { status: 403 });
    if (e?.status === 404) throw new Error(e.message, { cause: e });
    throw e;
  }
  if (repository?.object === null && (repository.head?.oid || repository.isEmpty)) return new Map();
  const entries = repository?.object?.entries;
  if (!Array.isArray(entries) || entries.some((e) => typeof e?.name !== "string")) throw new Error("GitHub did not return the workflow tree");
  return new Map(entries.map(({ name, object }) => [`${directory}/${name}`, object]));
}

/** One lazy tree read, including when several checks ask before it answers. Parse only the files they use. */
export function workflowReader(read) {
  let tree;
  const docs = new Map();
  const text = async (path) => {
    const entries = path.startsWith(`${directory}/`) ? await (tree ??= workflowTree(read)) : null;
    if (!entries?.has(path)) throw Object.assign(new Error(`no workflow ${path}`), { status: 404 });
    const blob = entries.get(path);
    if (blob?.isBinary || blob?.isTruncated || typeof blob?.text !== "string") throw new Error(`GitHub gave no whole text of ${path}`);
    return blob.text;
  };
  const parse = async (path) => {
    try {
      return { doc: parseYaml(await text(path)) };
    } catch (error) {
      return { error };
    }
  };
  const file = (path) => {
    if (!docs.has(path)) docs.set(path, parse(path));
    return docs.get(path);
  };
  const listed = async (workflows) => {
    const files = new Map();
    for (const { path } of workflows) {
      if (!path.startsWith("dynamic/")) files.set(path, await file(path));
    }
    return files;
  };
  return { text, file, listed };
}

export function workflowFiles(repo, opts, ref = "HEAD") {
  return workflowReader(() => graphql(query, { owner: repo.owner, name: repo.name, ref, path: `${ref}:${directory}` }, { ...opts, anyViewer: true }));
}

// Immutable heads can be shared across a stage's checks. Keep them out of its on-disk REST cache.
const heads = new WeakMap();
export function commitWorkflows(repo, token, cache = new Map()) {
  const scope = readsFor({}) ?? cache;
  if (!heads.has(scope)) heads.set(scope, new Map());
  const tokens = heads.get(scope);
  if (!tokens.has(token)) tokens.set(token, new Map());
  const readers = tokens.get(token);
  const scan = new Map();
  return async (sha, path) => {
    const key = `${repo.full}@${sha}`;
    if (!scan.has(sha)) {
      if (!readers.has(key)) readers.set(key, workflowFiles(repo, { token }, sha));
      scan.set(sha, readers.get(key));
    }
    const reader = scan.get(sha);
    try {
      return await reader.text(path);
    } catch (e) {
      // This scan keeps its one answer. The next scan may retry.
      if (transientError(e) && readers.get(key) === reader) readers.delete(key);
      throw e;
    }
  };
}
