// The `uses:` references a hand-over adds or changes (#1580): each action or reusable workflow its workflow and action
// files name, looked up before the hand-over is offered, so a pin a worker made up goes back to it instead of failing
// on every push once a person applied it. outbox.mjs checkHandover reads them off the files as git has them before and
// after the hand-over, with what the merged tree holds at a local `./` path; handoff.mjs handoverChecker looks the
// others up with Pendulum's own token, each distinct read once a stage, and referenceVerdict decides on the answers. One
// GitHub does not let this token read is no fault: the hand-over says it is unchecked. `docker://` is left alone.
import { sameRepo } from "./logic.mjs";
import { basename } from "node:path/posix";
import { rest } from "./github.mjs";
import { handoverName, plainText, workflowFile } from "./handover.mjs";
import { parseYaml, trailingComments } from "./yaml.mjs";

const ACTION_FILES = ["action.yml", "action.yaml", "Dockerfile", "dockerfile"];
/** A full commit id's length, and the shortest abbreviation git prints by default. */
const COMMIT_LENGTH = 40;
const SHORT_LENGTH = 7;
/** A commit id as GitHub answers one, and as a full pin names one. */
const isCommit = (id) => id.length === COMMIT_LENGTH && [...id].every((c) => "0123456789abcdef".split("").includes(c));
/** What git takes in no ref name, besides control characters. */
const NOT_IN_REF = new Set([..." ~^:?*[\\\u007f"]);
/** Whether `ref` can be a ref's name: no control character, none git refuses, and no empty, `.` or `..` segment, percent-encoded or not. */
const refName = (ref) => [...ref].every((c) => c > " " && !NOT_IN_REF.has(c)) && ref.replace(/%2e/gi, ".").replace(/%2f/gi, "/").split("/").every((s) => !["", ".", ".."].includes(s));
/**
 * Whether a comment's first word is a full version, as a pin's comment names its tag (`# v4.0.5`). A partial one
 * (`# v4`) names a tag that moves on, so it says nothing of the commit pinned, and is not looked up.
 */
const isVersion = (word) => {
  const [major, minor, ...patch] = (word[0] === "v" ? word.slice(1) : word).split(".");
  return refName(word) && [major, minor].every((n) => n !== "" && Number.isInteger(Number(n))) && Number.isInteger(Number.parseInt(patch[0], 10));
};

/** Whether `path` is a file GitHub reads `uses:` from: a workflow, or an action's own file. */
export const namesActions = (path) => workflowFile(path) || ["action.yml", "action.yaml"].includes(basename(path));

/**
 * Every reference in a workflow's or an action's text: [{uses, version, job, made}]. `version`: the version its
 * comment names in full, or null; `job`: a reusable workflow's (a job's `uses:`), not a step's; `made`: a step before
 * it, other than a plain checkout of this repository, could have put its local path there, as could the steps of a job
 * that calls an action's own. Throws on YAML it cannot read.
 */
export function usesIn(text) {
  const doc = parseYaml(text);
  const comments = trailingComments(text, "uses");
  const out = [];
  const add = (uses, more) => {
    if (typeof uses !== "string") return;
    const words = (comments.get(uses) ?? [""]).map((c) => c.trim().split(/\s+/)[0]);
    for (const w of new Set(words)) out.push({ uses: uses.trim(), version: isVersion(w) ? w : null, ...more });
  };
  const steps = (list, made) => {
    for (const s of Array.isArray(list) ? list : []) {
      add(s?.uses, { job: false, made });
      made ||= !["actions/checkout"].includes(String(s?.uses ?? "").trim().split("@")[0]) || !!(s.with?.path || s.with?.repository);
    }
  };
  for (const j of Object.values(doc?.jobs && typeof doc.jobs === "object" ? doc.jobs : {})) {
    add(j?.uses, { job: true, made: false });
    steps(j?.steps, false);
  }
  steps(doc?.runs?.steps, true);
  return out;
}

const isLocal = (uses) => uses[0] === ".";
/** `docker://image`: the one form with a scheme, not a repository's. */
const isImage = (uses) => uses.split("://").length > 1;

/**
 * The references the hand-over's `files` ([{path, before, after}], texts, null for none) add or change: {refs: usesIn's,
 * each once, with its `file`; unread: the files whose YAML cannot be read}.
 */
export function addedUses(files) {
  const refs = [];
  const unread = [];
  // What came before it matters only to a local path: a step added ahead of a remote reference does not make that one new.
  const key = (r) => JSON.stringify([r.uses, r.version, r.job, isLocal(r.uses) && r.made]);
  for (const f of files) {
    if (f.after === null || !namesActions(f.path)) continue;
    let had = new Set();
    try {
      if (f.before !== null) had = new Set(usesIn(f.before).map(key));
    } catch {
      // A file that could not be read before: every reference it has now counts as added.
    }
    try {
      for (const r of usesIn(f.after)) if (!isImage(r.uses) && !had.has(key(r)) && !refs.some((x) => key(x) === key(r))) refs.push({ file: f.path, ...r });
    } catch {
      unread.push(f.path);
    }
  }
  return { refs, unread };
}

/** The repository path a local reference names ("" for the root), or null for one that is not local or leaves the repository. */
export function localPath(uses) {
  if (!isLocal(uses)) return null;
  const parts = uses.split("/").filter((p) => p && p !== ".");
  return parts.includes("..") ? null : parts.join("/");
}

/**
 * `owner/repo[/path]@ref` in its parts, or null for a text that is no such reference: the name in the characters
 * Pendulum shows (handoverName: no `%`, no empty, `.` or `..` segment) and a ref git takes, so no part of it can lead a
 * request to another endpoint.
 */
export function remoteOf(uses) {
  const [name, ...after] = uses.split("@");
  const ref = after.join("@");
  const [owner, repo, ...path] = name.split("/");
  if (!repo || !handoverName(name) || !refName(ref)) return null;
  return { repo: `${owner}/${repo}`, path: path.join("/"), ref };
}

/** What a tree read says is missing at a reference's path (`tree`: "file", a directory's names, or null for nothing there), or "". */
const pathFault = (ref, tree) => {
  if (ref.job) return tree === "file" ? "" : "no workflow file is there";
  return Array.isArray(tree) && tree.some((n) => ACTION_FILES.includes(n)) ? "" : "no directory with an action.yml, action.yaml or Dockerfile is there";
};

/**
 * What the answers about a reference come to: {} for one that resolves, {fault} for one that does not or whose version
 * comment names another commit's tag, {unchecked} (why) for one that could not be read. `seen`: `tree`, what is at its
 * path (pathFault's; for a local one, in the merged tree), and for the others `commit` and `tag` (its version comment's),
 * each {value: the commit id} or GitHub's refusal {status} (null for no answer), `tree` in {value} or {status} too.
 * `object`: the commit an annotated tag's own object id, pinned, points to ({value}, read when `commit` is refused).
 * GitHub answers 422 for a ref a repository lacks, and 404 for a repository the token cannot see.
 */
export function referenceVerdict(ref, seen, { own = "" } = {}) {
  if (isLocal(ref.uses)) {
    if (localPath(ref.uses) === null) return { unchecked: "it leaves the repository" };
    const why = pathFault(ref, seen.tree);
    if (!why) return {};
    return ref.made ? { unchecked: "a step before it could put it there" } : { fault: `${why} in this repository with the hand-over applied` };
  }
  const r = remoteOf(ref.uses);
  if (!r) return { fault: "it is no reference GitHub takes (owner/repo@ref, owner/repo/path@ref or ./path)" };
  const { commit, tag, tree, object } = seen;
  const named = tag?.value ? `; ${ref.version} there is ${tag.value}` : "";
  if (object?.value) return { unchecked: `it pins an annotated tag's own id; the commit to pin is ${object.value}` };
  if (commit.status === 422) return { fault: `${r.repo} has no commit, tag or branch ${r.ref}${named}` };
  if (!commit.value) return { unchecked: commit.status === 404 ? `GitHub shows Pendulum no repository ${r.repo}: it is private or not there` : `GitHub did not answer for ${r.repo}` };
  if (r.ref.length >= SHORT_LENGTH && r.ref.length < COMMIT_LENGTH && commit.value.startsWith(r.ref)) return { fault: `GitHub Actions takes no shortened commit id; the commit is ${commit.value}` };
  if (tag?.value && tag.value !== commit.value) return { fault: `its comment says ${ref.version}, but ${r.repo}'s ${ref.version} is ${tag.value}` };
  if (tree?.status === 404 || (tree && "value" in tree)) {
    const why = pathFault(ref, tree.value ?? null);
    if (why && sameRepo(r.repo, own)) return { unchecked: `${why} at ${r.ref} in this repository yet` };
    if (why) return { fault: `${why}: ${r.path} at ${r.ref} in ${r.repo}` };
  } else if (tree) return { unchecked: `GitHub did not answer for ${r.path} in ${r.repo}` };
  if (tag && !tag.value && tag.status !== 422) return { unchecked: `GitHub did not answer for ${r.repo}'s ${ref.version}` };
  return {};
}

/**
 * A stage's reader of references for `repo`'s hand-overs, with Pendulum's token (`opts`): (added, checkHandover's
 * `references`) => {faults: [text], unchecked: [{uses, why}]}. Each distinct read is made once, and none waits: its
 * deadline is already reached (github.mjs rest `deadlineAt`), so a quota spent, a rate limit, a lost network or a 5xx
 * leaves its reference unchecked at once. Only a commit id is taken as an answer's value, no other text of GitHub's
 * reaches a fault, and every text of the hand-over's is printed as plainText.
 */
export function referenceReader(repo, opts) {
  const reads = new Map();
  const read = (path, more, value) => {
    if (!reads.has(path)) reads.set(path, rest(path, { ...opts, ...more, noRateWait: true, deadlineAt: Date.now() }).then((v) => ({ value: value(v) }), (e) => ({ status: e?.status ?? null })));
    return reads.get(path);
  };
  const id = (v) => (isCommit(String(v ?? "").trim()) ? String(v).trim() : null);
  const enc = (p) => p.split("/").map(encodeURIComponent).join("/");
  const commitOf = (name, ref) => read(`repos/${name}/commits/${enc(ref)}`, { raw: "Accept: application/vnd.github.sha" }, id);
  const look = async (ref) => {
    const r = remoteOf(ref.uses);
    if (!r) return { tree: ref.tree };
    const commit = await commitOf(r.repo, r.ref);
    const known = !!commit.value;
    // The version comment's tag, where the repository can be read: the commit it is, for the worker, when the pin is none.
    const tag = ref.version && isCommit(r.ref) && (known || commit.status === 422) ? await commitOf(r.repo, `refs/tags/${ref.version}`) : null;
    const object = commit.status === 422 && isCommit(r.ref) ? await read(`repos/${r.repo}/git/tags/${r.ref}`, {}, (v) => (["commit"].includes(v?.object?.type) ? id(v.object.sha) : null)) : null;
    const tree = r.path && known ? await read(`repos/${r.repo}/contents/${enc(r.path)}?ref=${commit.value}`, {}, (v) => (Array.isArray(v) ? v.map((e) => e.name) : v?.type === "file" ? "file" : null)) : null;
    return { commit, tag, tree, object };
  };
  return async ({ refs, unread }) => {
    const verdicts = await Promise.all(refs.map(async (ref) => ({ ref, ...referenceVerdict(ref, await look(ref), { own: repo.full }) })));
    return {
      faults: verdicts.filter((v) => v.fault).map((v) => `${plainText(v.ref.file)}: uses: ${plainText(v.ref.uses)}${v.ref.version ? ` # ${plainText(v.ref.version)}` : ""}: ${plainText(v.fault)}`),
      unchecked: [...verdicts.filter((v) => v.unchecked).map((v) => ({ uses: plainText(v.ref.uses), why: plainText(v.unchecked) })), ...unread.map((uses) => ({ uses: plainText(uses), why: "its YAML could not be read" }))],
    };
  };
}
