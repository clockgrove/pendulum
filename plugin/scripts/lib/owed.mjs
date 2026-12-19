// Owed hand-overs (#1102): a hand-over Pendulum published (handover.mjs) that a person has not applied yet, on an open
// or a closed Objective alike. The `pendulum:handover` label names the candidates (a person dismisses one by taking it
// off); whether one is still owed is decided from facts, never from the label alone: a pull request from its
// `pendulum-handover/<issue>` branch that merged after Pendulum last wrote the hand-over applied it, and so does a
// default branch whose head already holds every change it makes. For each one still owed, where it stands on the
// default branch's head is an exact check (outbox.mjs handoverStanding: the patch applied on a scratch tree of that head,
// file by file, on exact blobs): it still applies, or it is stale, naming the files that conflict. The blobs that check
// needs come from GitHub (one GraphQL query per hand-over) into a scratch repository of their own, each checked against
// its id, so it runs with or without a clone and never in one. `pendulum status`, the finish card and `pendulum wait`
// read it here. Reads as steps (steps.mjs `{owed: ...}`), made by owedIo; the decision (owedOf) is pure.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { exec } from "./proc.mjs";
import { graphql, listComments, ownHeadPrs, rest } from "./github.mjs";
import { carriesHandover, handoverBranch, handoverMarker, handoverOf, patchFiles } from "./handover.mjs";
import { handoverPreImages, handoverStanding } from "./outbox.mjs";

const ms = (t) => Date.parse(t ?? "") || 0;

/**
 * Pendulum's hand-over comment on issue `n` among `comments` (its marker first, Pendulum's own: `own`), the newest:
 * {url, at (its last write), patch (handover.mjs handoverOf; null for a notice with none)}; null with none.
 */
export function handoverCommentOf(comments, n, own) {
  const mark = `${handoverMarker(n)}\n`;
  const c = (comments || []).filter((x) => own(x) && String(x.body || "").startsWith(mark)).sort((a, b) => ms(a.updated_at ?? a.created_at) - ms(b.updated_at ?? b.created_at)).at(-1);
  if (!c) return null;
  return { url: c.html_url ?? null, at: c.updated_at ?? c.created_at ?? null, patch: handoverOf(c.body.slice(mark.length)) };
}

/** The pull request from `pendulum-handover/<n>` (`handoverPulls`) that merged at or after the hand-over's last write (`at`), the newest; null with none. */
export const appliedBy = (handoverPulls, at) =>
  (handoverPulls || []).filter((p) => p?.merged_at && ms(p.merged_at) >= ms(at)).sort((a, b) => ms(a.merged_at) - ms(b.merged_at)).at(-1) ?? null;

/**
 * The Objective's pull request the hand-over goes with, the newest of `pulls` (those from `pendulum/<n>`, any state): one
 * that carries it (Pendulum's line in its body, handover.mjs carriesHandover), or one still open (its body may not carry
 * the line yet). One closed without merging before the hand-over's last write (`at`: a restart's, whose new run wrote
 * it again) is not it. Null with none: the hand-over is the whole change.
 */
export const carrierOf = (pulls, n, at = null) =>
  (pulls || [])
    .filter((p) => (carriesHandover(p?.body, n) || p?.state === "open") && !(at && p.state !== "open" && !p.merged_at && ms(p.closed_at) && ms(p.closed_at) < ms(at)))
    .sort((a, b) => ms(a.created_at) - ms(b.created_at))
    .at(-1) ?? null;

/**
 * Where `pendulum handover <n> --push` puts the hand-over now (#1104, #1451), from the PRs on `pendulum/<n>` (`pulls`,
 * any state) and the hand-over's last write (`at`), by the state of the Objective's PR it goes with (carrierOf). The
 * hand-over may use what that PR adds, and the PR's own checks may need the hand-over, so the two never land apart
 * with the hand-over first: while the PR is open it goes onto the PR's branch (`onto`), checked, reviewed and merged
 * with it; once it merged, onto the default branch through its own PR. {push: true, pr: null} with no such PR (the
 * hand-over is the whole change); {push: true, pr, onto} while it is open; {push: true, pr, mergedAt} once it merged;
 * {push: false, pr, why} once it closed without merging.
 */
export function handoverOrder(pulls, n, at = null) {
  const carrier = carrierOf(pulls, n, at);
  if (!carrier) return { push: true, pr: null };
  if (carrier.merged_at) return { push: true, pr: carrier.number, mergedAt: carrier.merged_at };
  if (carrier.state === "open") return { push: true, pr: carrier.number, onto: `pendulum/${n}` };
  return { push: false, pr: carrier.number, why: `the hand-over was derived with PR #${carrier.number}, which closed without merging: it needs deriving again` };
}

/**
 * Whether issue `issue` (GitHub's issue object) owes a hand-over, from its facts: `comment` (handoverCommentOf),
 * `pulls` (the PRs from `pendulum/<n>`), `handoverPulls` (those from `pendulum-handover/<n>`) and `standing`
 * (outbox.mjs handoverStanding's answer on the default branch's head, or {kind: "unknown", why}). Null when nothing is
 * owed: a hand-over PR merged after the hand-over's last write, or the head holds every change (`applied`). Otherwise
 * {number, title, url, state, posted (Pendulum's comment carries the patch), files, comment, command, pr (the PR carrying it), waitsFor (that PR while unmerged: the
 * hand-over goes onto its branch, or after it), since (its merge, or the comment's last write when the hand-over is the whole change;
 * null while it waits), standing}.
 */
export function owedOf({ issue, comment, pulls = [], handoverPulls = [], standing = null }) {
  const n = issue.number;
  const base = { number: n, title: issue.title ?? "", url: issue.html_url ?? null, state: issue.state ?? null, command: `pendulum handover ${n}` };
  if (!comment?.patch) return { ...base, posted: false, files: [], comment: comment?.url ?? null, pr: null, waitsFor: null, since: null, standing: standing ?? { kind: "unknown", why: comment ? "Pendulum's hand-over comment carries no patch" : "no hand-over comment of Pendulum's own on the issue" } };
  if (appliedBy(handoverPulls, comment.at) || standing?.kind === "applied") return null;
  const carrier = carrierOf(pulls, n, comment.at);
  return {
    ...base,
    posted: true,
    files: patchFiles(comment.patch),
    comment: comment.url,
    pr: carrier?.number ?? null,
    waitsFor: carrier && !carrier.merged_at ? carrier.number : null,
    since: carrier ? (carrier.merged_at ?? null) : comment.at,
    standing: standing ?? { kind: "unknown", why: "not checked" },
  };
}

/** The parent directory of a path, "" for the root. */
const parentOf = (p) => (posix.dirname(p) === "." ? "" : posix.dirname(p));
/** Every directory a path lies under but the root, outermost first. */
const ancestorsOf = (p) => {
  const out = [];
  for (let d = parentOf(p); d; d = parentOf(d)) out.unshift(d);
  return out;
};

/**
 * The GraphQL query that reads what the standing check needs at commit `head` for `patch` (its pre-images from
 * outbox.mjs handoverPreImages): each file's object there (`f<i>`), each directory it lies under (`d<j>`: what it is,
 * and a tree's entries, for the file's mode) and each pre-image blob (`o<k>`), texts included. {query, variables, pre, dirs}, or null when the patch
 * is not in Pendulum's form.
 */
export function standingQuery(repo, head, patch) {
  const pre = handoverPreImages(patch, head.length);
  if (!pre) return null;
  const dirs = [...new Set(pre.flatMap((p) => [parentOf(p.path), ...ancestorsOf(p.path)]))];
  const ids = [...new Set(pre.map((p) => p.pre).filter(Boolean))];
  const blob = "... on Blob { oid text isBinary isTruncated }";
  const fields = [
    ...pre.map((_, i) => `f${i}: object(expression: $f${i}) { __typename ${blob} }`),
    ...dirs.map((_, j) => `d${j}: object(expression: $d${j}) { __typename ... on Tree { entries { name mode oid type } } }`),
    ...ids.map((_, k) => `o${k}: object(oid: $o${k}) { ${blob} }`),
  ];
  const decl = ["$owner: String!", "$name: String!", ...pre.map((_, i) => `$f${i}: String!`), ...dirs.map((_, j) => `$d${j}: String!`), ...ids.map((_, k) => `$o${k}: GitObjectID!`)];
  const variables = { owner: repo.owner, name: repo.name, ...Object.fromEntries(pre.map((p, i) => [`f${i}`, `${head}:${p.path}`])), ...Object.fromEntries(dirs.map((d, j) => [`d${j}`, `${head}:${d}`])), ...Object.fromEntries(ids.map((id, k) => [`o${k}`, id])) };
  return { query: `query(${decl.join(", ")}) { repository(owner: $owner, name: $name) { ${fields.join(" ")} } }`, variables, pre, dirs, ids };
}

/**
 * What standingQuery's answer (`data`) holds, for standingRun: `entries` (each file of the patch the head has as a blob:
 * {path, mode (git's six octal digits), id}), `blobs` ({id: text} for those files and the pre-images), `blocked` (files
 * of the patch the head has as something no file can be laid on: a directory, a submodule, or under a path that is no
 * directory), or `why` when a blob's text is not to be had exactly (binary or cut).
 */
export function standingObjects(data, q) {
  const r = data?.repository ?? {};
  const listing = new Map(q.dirs.map((d, j) => [d, r[`d${j}`]?.entries ?? []]));
  // A directory on a file's way that the head has as something else (a file, a submodule): nothing can be laid there.
  // GitHub reads a submodule's path, and any path under it, as nothing; only its parent's listing names it (a commit).
  const listed = (p) => listing.get(parentOf(p))?.find((x) => x.name === posix.basename(p))?.type ?? null;
  const noTree = new Set(q.dirs.filter((d, j) => (r[`d${j}`] && r[`d${j}`].__typename !== "Tree") || (d && listed(d) && listed(d) !== "tree")));
  const out = { entries: [], blobs: {}, blocked: [], why: null };
  const take = (o) => {
    if (!o?.oid) return;
    if (o.isBinary || o.isTruncated || typeof o.text !== "string") out.why ??= `GitHub gave no whole text of blob ${o.oid.slice(0, 12)}`;
    else if (out.blobs[o.oid] !== undefined && out.blobs[o.oid] !== o.text) out.why ??= `GitHub gave two texts of blob ${o.oid.slice(0, 12)}`;
    else out.blobs[o.oid] = o.text;
  };
  q.pre.forEach((p, i) => {
    const o = r[`f${i}`];
    if (ancestorsOf(p.path).some((d) => noTree.has(d)) || (listed(p.path) && listed(p.path) !== "blob")) return void out.blocked.push(p.path);
    if (!o) return;
    if (o.__typename !== "Blob") return void out.blocked.push(p.path);
    const e = listing.get(parentOf(p.path)).find((x) => x.name === posix.basename(p.path));
    out.entries.push({ path: p.path, mode: Number(e?.mode ?? 0o100644).toString(8).padStart(6, "0"), id: o.oid });
    take(o);
  });
  q.ids.forEach((_, k) => take(r[`o${k}`]));
  return out;
}

/**
 * The standing check on GitHub's objects (standingObjects): a fresh bare repository in a temp directory, with no
 * configuration of anyone's, holding each blob (written from its text and refused unless it hashes to its id) and a
 * tree of the head's entries for the patch's files, then outbox.mjs handoverStanding on that tree. A file no file can be
 * laid on at the head (`blocked`) conflicts. Removed after; nothing else is written.
 */
export async function standingRun({ patch, entries = [], blobs = {}, blocked = [], why = null }) {
  if (why) return { kind: "unknown", why };
  const tmp = mkdtempSync(join(tmpdir(), "pendulum-owed-"));
  const gd = join(tmp, "repo.git");
  const env = { PATH: process.env.PATH, HOME: tmp, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", GIT_INDEX_FILE: join(tmp, "index") };
  const git = (args, o = {}) => exec("git", ["--git-dir", gd, ...args], { env, maxBytes: 64 * 1024 * 1024, ...o });
  try {
    if ((await exec("git", ["init", "-q", "--bare", gd], { env })).code !== 0) return { kind: "unknown", why: "git could not make a scratch repository" };
    for (const [id, text] of Object.entries(blobs)) {
      const w = await git(["hash-object", "-w", "--stdin"], { input: Buffer.from(text, "utf8") });
      if (w.code !== 0 || w.stdout.trim() !== id) return { kind: "unknown", why: `GitHub's text of blob ${id.slice(0, 12)} does not hash to it` };
    }
    const lines = entries.map((e) => `${e.mode} ${e.id}\t${e.path}\0`).join("");
    if ((await git(["read-tree", "--empty"])).code !== 0 || (lines && (await git(["update-index", "-z", "--index-info"], { input: lines })).code !== 0)) return { kind: "unknown", why: "git could not build the head's tree" };
    const tree = (await git(["write-tree", "--missing-ok"])).stdout.trim();
    if (!tree) return { kind: "unknown", why: "git could not build the head's tree" };
    const s = await handoverStanding(git, { patch, tree, index: join(tmp, "check") });
    if (!blocked.length || s.kind === "unknown") return s;
    const off = (xs) => xs.filter((p) => !blocked.includes(p));
    return { kind: "stale", landed: off(s.landed), pending: off(s.pending), conflicts: [...off(s.conflicts), ...blocked] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * owedSteps' reads, each a generator (`yield*`): `head()` (GraphQL's defaultBranchRef answer), `comments(n)`,
 * `pulls(head)` (the PRs from branch `head`, any state), `graphql(query, variables)` and `standing(args)` (standingRun).
 * A read may answer `{unknown: why}` instead (refused, or over a budget). owedAsk's are plain steps (`{owed: ...}`)
 * for owedIo; `pendulum status` gives its own, counted and paged.
 */
export const owedAsk = {
  *head() {
    return yield { owed: "head" };
  },
  *comments(issue) {
    return yield { owed: "comments", issue };
  },
  *pulls(head) {
    return yield { owed: "pulls", head };
  },
  *graphql(query, variables) {
    return yield { owed: "graphql", query, variables };
  },
  *standing(args) {
    return yield { owed: "standing", ...args };
  },
};

const unknownOf = (x) => (x && typeof x === "object" && !Array.isArray(x) && "unknown" in x ? String(x.unknown) : null);

/** The default branch's head as steps (`ask.head`, owedAsk): {name, oid}, or {unknown: why}. */
export function* headSteps(ask = owedAsk) {
  const d = yield* ask.head();
  const ref = d?.repository?.defaultBranchRef;
  return ref?.target?.oid ? { name: ref.name, oid: ref.target.oid } : { unknown: unknownOf(d) ?? "the default branch's head could not be read" };
}

/**
 * Issue `issue`'s hand-over as steps (owedOf's facts, read through `ask`, owedAsk): its comments (`comments` when the
 * caller read them already), the PRs from `pendulum/<n>` and `pendulum-handover/<n>`, then, unless a hand-over PR
 * applied it, standingQuery at `head` (headSteps' answer) and standingRun. `own` tells Pendulum's comments. Returns
 * owedOf's answer; a read that answers `{unknown: why}` leaves the standing unknown with that reason.
 */
export function* owedSteps(repo, issue, { comments = null, own, head, ask = owedAsk }) {
  const n = issue.number;
  const unknown = (why, facts = {}) => owedOf({ issue, ...facts, standing: { kind: "unknown", why } });
  const list = comments ?? (yield* ask.comments(n));
  if (unknownOf(list)) return unknown(unknownOf(list));
  const comment = handoverCommentOf(list, n, own);
  if (!comment?.patch) return owedOf({ issue, comment });
  const pulls = yield* ask.pulls(`pendulum/${n}`);
  if (unknownOf(pulls)) return unknown(unknownOf(pulls), { comment });
  const handoverPulls = yield* ask.pulls(handoverBranch(n));
  if (unknownOf(handoverPulls)) return unknown(unknownOf(handoverPulls), { comment, pulls });
  if (appliedBy(handoverPulls, comment.at)) return null;
  if (!head?.oid) return unknown(head?.unknown ?? "the default branch's head was not read", { comment, pulls, handoverPulls });
  const q = standingQuery(repo, head.oid, comment.patch);
  if (!q) return unknown("Pendulum's hand-over comment is not in the form Pendulum writes", { comment, pulls, handoverPulls });
  const d = yield* ask.graphql(q.query, q.variables);
  if (unknownOf(d)) return unknown(unknownOf(d), { comment, pulls, handoverPulls });
  const standing = { ...(yield* ask.standing({ patch: comment.patch, ...standingObjects(d, q) })), head: head.oid };
  return owedOf({ issue, comment, pulls, handoverPulls, standing });
}

/**
 * owedSteps' and headSteps' reads made on GitHub for `repo` ({owner, name, full}) with `opts`; the standing check run
 * here (standingRun). A failed read of the head or the objects answers {unknown: why}: the standing is then unknown.
 * A failed read of the comments or the PRs throws: whether the hand-over waits for a PR is never guessed.
 */
export const owedIo = (repo, opts) => (step) => {
  const orUnknown = (p, what) => p.catch((e) => ({ unknown: `${what} could not be read: ${String(e?.message || e).slice(0, 120)}` }));
  switch (step.owed) {
    case "head":
      return orUnknown(graphql("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } } }", { owner: repo.owner, name: repo.name }, opts), "the default branch's head");
    case "comments":
      return listComments(repo, step.issue, opts);
    case "pulls":
      return rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:${step.head}`)}&per_page=100`, { ...opts, paginate: true }).then((list) => ownHeadPrs(list));
    case "graphql":
      return orUnknown(graphql(step.query, step.variables, opts), "the hand-over's files on the default branch");
    case "standing":
      return standingRun(step);
    default:
      throw new Error(`no such step: ${JSON.stringify(step)}`);
  }
};

/**
 * An owed hand-over (owedOf) in words, one line: what to apply and how, since when, and where it stands on the default
 * branch's head (applies, or stale with the files that conflict, or unknown with why).
 */
export function owedText(o) {
  const files = o.files.length ? o.files.map((f) => `\`${f}\``).join(", ") : "no file read";
  const when = o.waitsFor ? `goes onto PR #${o.waitsFor}'s branch while it is open, or applies after it merges` : o.since ? `owed since ${o.since}${o.pr ? ` (PR #${o.pr} merged)` : " (the hand-over is the whole change)"}` : "owed";
  const s = o.standing ?? { kind: "unknown", why: "not checked" };
  const at = s.head ? ` at ${s.head.slice(0, 7)}` : "";
  const stands =
    s.kind === "applies"
      ? `still applies to the default branch${at}: \`${o.command}\`, then \`${o.command} --push\``
      : s.kind === "stale"
        ? `stale: the default branch${at} conflicts with it in ${s.conflicts.map((f) => `\`${f}\``).join(", ")}${s.landed?.length ? ` (it already has ${s.landed.map((f) => `\`${f}\``).join(", ")})` : ""}; re-derive it, do not push it as it is`
        : `where it stands is unknown: ${s.why}`;
  return `${files}; ${when}; ${stands}${o.comment ? ` (${o.comment})` : ""}`;
}
