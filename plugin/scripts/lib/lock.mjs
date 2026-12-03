// A real create-only lock in GitHub, for launches that more than one process may attempt (the Actions launcher's
// runs, the dispatcher's re-launch): a git ref under refs/pendulum-launch/. Creating a ref that
// exists is refused (HTTP 422), so of two creators exactly one holds it; a sandbox record's write-then-read-back claim
// cannot promise that. The ref points at a commit object of its own (no parents, the default branch's tree) whose
// author is Pendulum, whose message is the ref (then a random line: git objects are named by their content, so two
// launchers in one second would otherwise make the same commit and both read it back as theirs) and whose author
// date is when it was taken, so a lock its holder never
// released (a crash, a cut job) is known to be stale. Taking over a stale lock and releasing one are compare-and-swap
// updates (GraphQL updateRefs with the oid that was read), so two launchers that read the same stale lock cannot both
// take it, and a release never drops a lock someone else holds now. Every decision is made on a read of the ref, never
// on an error's text. The App's contents write covers it; custom refs show in no branch or tag list. Small and shared:
// launch.mjs takes one per stage start and releases it, the dispatcher's tick (sweepLocks) clears stale and foreign ones.
// Each operation's control flow is a generator of steps (steps.mjs): takeSteps, releaseSteps, sweepLockSteps yield the
// git reads and writes they need (`lock`: commit, create, ref, object, swap, base) and decide on the answers; lockStep
// makes them on GitHub, each as the request lockRequest describes.
import { randomBytes } from "node:crypto";
import { graphql, rest } from "./github.mjs";
import { logTime } from "./clock.mjs";
import { drive } from "./steps.mjs";

export const LOCK_NAMESPACE = "pendulum-launch";
/**
 * A lock is held for one launcher call (the Action's launch job is cut at 5 minutes), so
 * one older than this has no live holder: the next launcher takes it over and the dispatcher's tick releases it.
 */
export const LOCK_STALE_MS = 15 * 60_000;
const PART = /^[A-Za-z0-9._-]{1,80}$/;
const ZERO = "0".repeat(40);
const AUTHOR = Object.freeze({ name: "Pendulum", email: "pendulum@users.noreply.github.com" });
const SWAP = `mutation($repositoryId: ID!, $refUpdates: [RefUpdate!]!) { updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) { clientMutationId } }`;

/** The lock for one cue of one stage of Objective `n`: `refs/pendulum-launch/<n>/<stage>-<cue>`. */
export function lockRef(n, stage, cue) {
  if (!Number.isSafeInteger(n) || n < 1 || !PART.test(stage) || !PART.test(cue)) throw new Error("a lock needs an issue number, a stage and a cue of plain characters");
  return `refs/${LOCK_NAMESPACE}/${n}/${stage}-${cue}`;
}

/** What locks need from the repository, read once per launch: its GraphQL id (for updateRefs) and the default branch's tree. */
export async function lockBase(repo, opts) {
  const d = await graphql(`query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id defaultBranchRef { target { ... on Commit { tree { oid } } } } } }`, { owner: repo.owner, name: repo.name }, opts);
  return { repositoryId: d?.repository?.id ?? null, tree: d?.repository?.defaultBranchRef?.target?.tree?.oid ?? null };
}

/**
 * The GitHub request one lock step (`step.lock`) is, as a plain description sendRequest sends as is: `commit` (POST a
 * commit, `body`), `create` (POST the ref `ref` at `sha`; an existing ref is refused, 422), `ref` (GET the ref; a
 * missing one is 404), `object` (GET the commit `oid`), `swap` (updateRefs: `ref` from `before` to `after`, ZERO
 * deletes; refused when it is not at `before`). `{method, path, body}` for REST, `{query, variables}` for GraphQL.
 */
export function lockRequest(repo, step) {
  const git = `repos/${repo.full}/git`;
  switch (step.lock) {
    case "commit":
      return { method: "POST", path: `${git}/commits`, body: step.body };
    case "create":
      return { method: "POST", path: `${git}/refs`, body: { ref: step.ref, sha: step.sha } };
    case "ref":
      return { method: "GET", path: `${git}/${step.ref.replace(/^refs\//, "ref/")}` };
    case "object":
      return { method: "GET", path: `${git}/commits/${step.oid}` };
    case "swap":
      return { query: SWAP, variables: { repositoryId: step.repositoryId, refUpdates: [{ name: step.ref, beforeOid: step.before, afterOid: step.after, force: true }] } };
    default:
      throw new Error(`not a lock step: ${JSON.stringify(step)}`);
  }
}

/** Send a request lockRequest (or launch.mjs recordRequest) describes, with `opts` (the token and the like). */
export const sendRequest = (req, opts) => (req.query ? graphql(req.query, req.variables, opts) : rest(req.path, { ...opts, ...(req.method === "GET" ? {} : { method: req.method, body: req.body }), ...(req.paginate ? { paginate: true } : {}) }));

/** One lock step made on GitHub: lockRequest's, or `base` (lockBase). */
export const lockStep = (repo, opts) => (step) => (step.lock === "base" ? lockBase(repo, opts) : sendRequest(lockRequest(repo, step), opts));

/**
 * Who holds the lock whose ref points at `object` (GitHub's `{sha, type}`): `{oid, at, foreign}`, the commit `c` read
 * for it (null for no commit). `foreign` is a ref Pendulum did not make the way takeSteps does (not a commit, another
 * author, a message whose first line is not the ref, no author date); its `at` is null.
 */
export function lockOfCommit(ref, object, c) {
  const oid = object?.sha ?? null;
  const mine = object?.type === "commit" && c?.author?.name === AUTHOR.name && c?.author?.email === AUTHOR.email && String(c?.message ?? "").split("\n")[0] === ref && Number.isFinite(Date.parse(c?.author?.date));
  return mine ? { oid, at: c.author.date, foreign: false } : { oid, at: null, foreign: true };
}

/** The lock as `object` names it: its commit read only when it is a commit. */
function* heldSteps(ref, object) {
  if (object?.type !== "commit") return lockOfCommit(ref, object, null);
  return lockOfCommit(ref, object, yield { lock: "object", oid: object.sha });
}

/** The lock as GitHub holds it now: null when the ref is absent (404), else heldSteps'. */
function* readSteps(ref) {
  let r;
  try {
    r = yield { lock: "ref", ref };
  } catch (e) {
    if (e?.status === 404) return null;
    throw e;
  }
  if (!r || Array.isArray(r) || r.ref !== ref) return null;
  return yield* heldSteps(ref, r.object);
}

/** Point `ref` at `after` only if it points at `before` now (ZERO deletes). Its answer is not trusted: callers read the ref. */
const swapStep = (base, ref, before, after) => ({ lock: "swap", repositoryId: base.repositoryId, ref, before, after });

/**
 * Take the lock, as steps: `{ taken: true, oid }` (oid: what release needs), or `{ taken: false, at, foreign? }` when
 * another holds it (`at` when it was taken). A lock older than `staleMs` is taken over by a compare-and-swap from the oid
 * read, so of two takers of one stale lock exactly one gets it. A foreign lock is not taken over here (sweepLocks
 * releases it). `base` is lockBase's. A refusal to create (422) with no ref there afterwards, twice, is not "held": the
 * error is thrown.
 */
export function* takeSteps(ref, { base, staleMs = LOCK_STALE_MS, now = () => Date.now() }) {
  if (!base?.tree || !base?.repositoryId) throw new Error("takeSteps needs lockBase(repo)");
  const commit = yield { lock: "commit", body: { message: `${ref}\n\n${randomBytes(8).toString("hex")}`, tree: base.tree, parents: [], author: { ...AUTHOR, date: new Date(now()).toISOString() } } };
  const oid = commit?.sha;
  let refused = null;
  // Twice at most: a holder that released between our refused create and our read leaves nothing to report.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      yield { lock: "create", ref, sha: oid };
      return { taken: true, oid };
    } catch (e) {
      if (e?.status !== 422) throw e;
      refused = e;
    }
    const held = yield* readSteps(ref);
    if (!held) continue;
    if (held.foreign) return { taken: false, at: null, foreign: true };
    if (now() - Date.parse(held.at) <= staleMs) return { taken: false, at: held.at };
    try {
      yield swapStep(base, ref, held.oid, oid);
    } catch {
      // read back below
    }
    const after = yield* readSteps(ref);
    return after?.oid === oid ? { taken: true, oid, tookOver: held.at } : { taken: false, at: after?.at ?? held.at };
  }
  throw refused;
}

/**
 * Release the lock taken as `oid`, as steps: a compare-and-swap delete, so a lock someone else holds now (it was taken
 * over) stays. True when it was ours and is gone, false when it was gone or another's; throws when it is still ours (the
 * next launcher takes it over once stale).
 */
export function* releaseSteps(ref, { oid, base }) {
  if (!oid || !base?.repositoryId) throw new Error("releaseSteps needs the oid takeSteps returned and lockBase(repo)");
  let failed = null;
  try {
    yield swapStep(base, ref, oid, ZERO);
  } catch (e) {
    failed = e;
  }
  const held = yield* readSteps(ref);
  if (held?.oid === oid) throw failed || new Error(`${ref} is still held`);
  return !failed;
}

/** Every lock in the repository, or those of Objective `n`: `[{ ref, issue, object }]`. */
export async function listLocks(repo, opts, { n = null } = {}) {
  const list = (await rest(`repos/${repo.full}/git/matching-refs/${LOCK_NAMESPACE}/${n ? `${n}/` : ""}`, { ...opts, paginate: true })) || [];
  return list.map((r) => ({ ref: r.ref, issue: Number(String(r.ref).split("/")[2]), object: r.object })).filter((l) => l.ref.startsWith(`refs/${LOCK_NAMESPACE}/`));
}

/**
 * The dispatcher's pass over the locks (listLocks' answer), as steps: releases (compare-and-swap) every lock older than
 * `staleMs` and every foreign one (anyone who can push can create a ref here; that is maintainer trust already, and a
 * foreign ref only blocks its cue). At most `max` a pass. Returns `[{ ref, action: "released" | "kept" | "skipped", reason }]`.
 */
export function* sweepLockSteps(locks, { base, staleMs = LOCK_STALE_MS, now = () => Date.now(), max = 30 }) {
  const out = [];
  for (const l of locks) {
    if (out.filter((r) => r.action === "released").length >= max) {
      out.push({ ref: l.ref, action: "skipped", reason: `${max} released this pass; next tick` });
      continue;
    }
    try {
      const held = yield* heldSteps(l.ref, l.object);
      const why = held.foreign ? "foreign lock" : now() - Date.parse(held.at) > staleMs ? `stale since ${logTime(held.at)}` : null;
      if (!why) {
        out.push({ ref: l.ref, action: "kept", reason: `held since ${logTime(held.at)}` });
        continue;
      }
      out.push((yield* releaseSteps(l.ref, { oid: held.oid, base })) ? { ref: l.ref, action: "released", reason: why } : { ref: l.ref, action: "skipped", reason: `${why}; changed meanwhile` });
    } catch (e) {
      out.push({ ref: l.ref, action: "skipped", reason: `unreadable (${e?.status ?? "error"})` });
    }
  }
  return out;
}

/** sweepLockSteps made on GitHub. */
export function sweepLocks(repo, { base, locks, staleMs, now, max, ...opts }) {
  return drive(sweepLockSteps(locks, { base, staleMs, now, max }), lockStep(repo, opts));
}
