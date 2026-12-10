// Sibling Objectives that change the same files (#277, #340, #365, #366, #906). Every Objective with work to write
// starts: a work stage started beside a sibling costs at most one rebase later, while holding it holds the whole stage.
// Every hand-off goes to review when it is ready, sibling or not: the review does not depend on the merge order, only
// the merge does. What waits is the merge queue's entry (session.mjs queueAheadSteps): a PR whose head conflicts with
// one already in the queue stays out until that one leaves, then its send-back rebases it and the review covers only
// the change since its covered head. Whether two heads conflict is a trial merge of the two (git merge-tree in a scratch
// mirror, siblingTrials), never a count of shared files. The send-backs of conflicting In-review PRs go in the release
// order (sendBackOrder): one is sent back only when no sibling ahead of it, which merges first, would make it conflict
// again. A start beside a sibling that shares files says so on the issue. Files come only from structure Pendulum
// already has: an open PR's changed files (GitHub's list) and the plan comment's `Files:` lines
// (pendulum-objective-plan). An Objective with neither (a first run before its plan) has unknown files: it overlaps
// nothing at its start.
import { listComments, objectiveLabeledAt, rest, upsertComment } from "./github.mjs";
import { planOf } from "./handoff.mjs";
import { REVIEW_LABEL, isSelf, marker, priorityOf, selfLogin, trustedAuthor } from "./logic.mjs";
import { accountWaitOf } from "./account-wait.mjs";
import { TrialUnread, trialMerges } from "./outbox.mjs";
import { waitOf, waitUntil } from "./third-party-review.mjs";
import { drive } from "./steps.mjs";

/** The plan line that names a checklist item's files (pendulum-objective-plan): `Files: a/b.mjs, c.md`. */
export const PLAN_FILES_KEY = "Files";
/** At most this many paths are kept per Objective: a plan line or a PR past it is read as its first ones. */
export const FILES_MAX = 200;
/**
 * The new trial merges one PR's judgement computes at most (a send-back's tick, a merge pass's queue check):
 * a pair of heads already merged in this process is read from its cache and counts nothing, and each PR has its own
 * bound, so early PRs never use up a later one's. A tick's merges are bounded by the pairs of its PRs, at most once
 * each (the cache). A bound on one PR's git work, not a judgement: past it, a pair is unread. `max` is settable (tests).
 */
export const TRIALS = { max: 50 };
/**
 * The longest a rebase waits for siblings (from its record's start): then it rebases beside them.
 * The default of the repository's sibling_wait_hours (inputs.mjs resolveInputs `siblingWaitMs`), which every function
 * here that bounds a wait takes as `waitMaxMs`.
 */
export const WAIT_MAX_MS = 6 * 3600_000;

/**
 * The states of the siblings a starting Objective's note names: Running (a worker is on it), and In review only when
 * Pendulum merges reviewed PRs itself (`autoMerge`); without that, an In-review PR waits for a person, as long as they take.
 */
export const activeStates = (autoMerge) => new Set(autoMerge ? ["Running", "In review"] : ["Running"]);

/** Placeholders a plan may write where an item changes no file: never a path. */
const PLACEHOLDER = /^\(?(?:none|n\/a|tbd|nothing|-+|—|–)\)?\.?$/i;

/**
 * One path as a plan names it, repository-relative, or null when it is no plain file path: absolute, `..`, a space, a
 * URL, a placeholder (none, n/a, TBD, a dash), a glob (`*`, `?`, `[`) or a directory (a trailing `/`).
 */
export function cleanPath(raw) {
  let p = String(raw ?? "").trim().replace(/^[`'"]+|[`'"]+$/g, "").trim();
  if (PLACEHOLDER.test(p)) return null;
  p = p.replace(/^\.\//, "");
  if (!p || p.length > 300 || /\s/.test(p) || /[*?[\]]/.test(p) || p.endsWith("/") || p.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.split("/").includes("..")) return null;
  return p;
}

/**
 * The files a plan's `Files:` lines name (a list marker before the key is allowed), in order, once each, at most
 * FILES_MAX. Entries are separated by commas; one that is not a plain file path is skipped. Prose elsewhere is never read.
 */
export function plannedFiles(text) {
  const out = new Set();
  const key = new RegExp(`^\\s*(?:[-*+]\\s+(?:\\[[ xX]\\]\\s+)?|\\d+[.)]\\s+)?\\**${PLAN_FILES_KEY}:\\**\\s*(.*)$`);
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = key.exec(line);
    if (!m) continue;
    for (const part of m[1].split(",")) {
      const p = cleanPath(part);
      if (p && out.size < FILES_MAX) out.add(p);
    }
  }
  return [...out];
}

/** The paths both lists name, sorted. */
export function sharedFiles(a, b) {
  const other = new Set(b || []);
  return [...new Set(a || [])].filter((p) => other.has(p)).sort();
}

/**
 * The notes (pure): `candidates` are the Objectives that may start, in pick order, each `{number, files}` (null:
 * unknown); `siblings` the active ones, each `{number, files, state}`; `slots` how many start. Every candidate starts
 * while slots last, overlap or not: an Objective with known files has a plan, so its work stage has work of its own to
 * write, and waiting holds that whole stage where starting costs at most one rebase (the merge queue's entry waits instead,
 * session.mjs queueAheadSteps). One that shares files with a sibling, or an earlier starter of this tick, gets a note naming them.
 * Returns `{ready, notes: [{number, with: [{number, shared}]}]}`.
 */
export function siblingOrder({ candidates, siblings, slots }) {
  const ready = [];
  const notes = [];
  const started = [];
  for (const c of candidates) {
    if (ready.length >= slots) break;
    ready.push(c.number);
    if (!c.files?.length) continue;
    const others = [...siblings, ...started].filter((s) => s.number !== c.number && s.files?.length);
    started.push({ number: c.number, files: c.files, state: "Running" });
    const overlaps = others.map((s) => ({ number: s.number, shared: sharedFiles(c.files, s.files) })).filter((o) => o.shared.length);
    if (overlaps.length) notes.push({ number: c.number, with: overlaps });
  }
  return { ready, notes };
}

/** A path for a comment: no backtick, angle bracket or line break of its own, so it ends no code span and starts no marker. */
const safePath = (p) => String(p).replace(/`/g, "").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\r\n]+/g, " ");
const list = (paths, max = 5) => `${paths.slice(0, max).map((p) => `\`${safePath(p)}\``).join(", ")}${paths.length > max ? ` and ${paths.length - max} more` : ""}`;
/** A wait's bound in hours, as a note says it (6, 1.5). */
const hours = (waitMaxMs) => Number((waitMaxMs / 3600_000).toFixed(2));

/** What a trial merge found (`w.files`, the paths it conflicts in), after a wait's sibling and cause. */
const found = (w, max) => (w.files?.length ? `: a trial merge of the two heads conflicts in ${w.files.length} file(s) (${list(w.files, max)})` : w.unread?.length || w.order ? "" : ": a trial merge of the two heads conflicts");
const causeOf = (w) => (w.cause ? ` (${w.cause})` : "");

/** Why a conflicting PR's rebase waits (sendBackOrder; the dispatcher's log line and its PR record). */
export const rebaseWaitReason = (w) => `its rebase waits for #${w.on} to merge first${causeOf(w)}${found(w, 3)}`;

/** The overlap comment's text on an Objective whose conflicting PR's rebase waits (its marker added by the caller). */
export const rebaseWaitNote = (w, prNumber, waitMaxMs = WAIT_MAX_MS) =>
  `Pendulum: PR #${prNumber} conflicts with the default branch, and its rebase waits for #${w.on} to merge first${causeOf(w)}${found(w, 5)}. Rebased now, it would need another rebase once #${w.on} merges. Once #${w.on} merges or stops, or after ${hours(waitMaxMs)} h of waiting at most, the dispatcher sends it back for its rebase.`;

/**
 * The overlap comment's text on an Objective that starts beside siblings it shares files with; `hold` when Pendulum
 * merges, so a PR that conflicts with one in the merge queue waits to enter it.
 */
export function besideNote(n, hold = false) {
  const each = n.with.map((o) => `#${o.number} (${list(o.shared, 3)})`).join("; ");
  const wait = hold ? " Each is reviewed when it is ready; where their changes conflict, the second waits to enter the merge queue until the first merges, then rebases once and its review covers only that rebase's change." : "";
  return `Pendulum: this Objective starts beside ${each}, which change some of the same files. Whichever merges second rebases onto the other when they conflict; each rebase and its cost show in that stage's progress comment.${wait}`;
}

/** The overlap comment's text once a waiting Objective's wait is over. */
export const clearedNote = (on) => `Pendulum: this Objective no longer waits for #${on}: no sibling ahead of it conflicts with it now.`;

// What was read, across ticks of one process (a local loop's serve keeps its process; an Actions tick starts empty):
// an issue's comments while its `updated_at` and comment count stay, a PR's files while its head stays.
const commentCache = new Map();
const prFileCache = new Map();
const CACHE_MAX = 500;
const remember = (map, key, value) => {
  if (map.size >= CACHE_MAX) map.clear();
  map.set(key, value);
  return value;
};
/** Empty the caches (tests: a new fake GitHub). */
export function forgetFiles() {
  commentCache.clear();
  prFileCache.clear();
  trialCache.clear();
}

// The paths each pair of heads conflicts in, across ticks of one process: a commit never changes, so neither does that.
const trialCache = new Map();

/** The git URL of `repo` on the GitHub server the run belongs to (GITHUB_SERVER_URL, else github.com). */
export const gitRemote = (repo) => `${(process.env.GITHUB_SERVER_URL || "https://github.com").replace(/\/+$/, "")}/${repo.full}.git`;

/** Past TRIALS.max new trial merges in one PR's judgement. */
export class TrialCap extends Error {}

/**
 * Trial merges of PR heads for one dispatcher tick or one merge pass (outbox.mjs trialMerges, one scratch mirror).
 * `scope()` is one PR's judgement: its `conflicts(a, b)` resolves to `{conflict, files}` for the two heads against the
 * default branch's head now, from this process's cache when that pair was merged on that head before; it rejects with
 * TrialUnread when the pair cannot be merged (`missing` the heads the server did not have) and with TrialCap past
 * `max` new merges in that scope. `conflicts` itself is one scope's. `max` bounds one PR's judgement; a tick's merges are
 * bounded by the pairs of its PRs, each merged at most once (the cache). The caller closes it.
 */
export function siblingTrials(repo, opts, { max = TRIALS.max } = {}) {
  const token = typeof opts?.token === "function" ? opts.token : () => opts?.token ?? null;
  const box = trialMerges({ remote: gitRemote(repo), token });
  const scope = () => {
    let left = max;
    return {
      async conflicts(a, b) {
        const [x, y] = [a, b].sort();
        const key = `${repo.full}|${await box.main()}|${x}|${y}`;
        if (trialCache.has(key)) return trialCache.get(key);
        if (left <= 0) throw new TrialCap(`past the ${max} trial merges one PR's judgement computes`);
        left -= 1;
        const { conflict, files } = await box.conflicts(x, y);
        return remember(trialCache, key, { conflict, files });
      },
    };
  };
  return { ...scope(), scope, close: () => box.close() };
}

/** The issue's comments, from the cache while its `updated_at` and comment count are what they were. */
async function commentsOf(repo, issue, opts) {
  if (!(issue.comments > 0)) return [];
  const id = `${repo.full}#${issue.number}`;
  const key = `${issue.updated_at}|${issue.comments}`;
  const hit = commentCache.get(id);
  if (hit?.key === key) return hit.comments;
  const comments = await listComments(repo, issue.number, opts);
  remember(commentCache, id, { key, comments });
  return comments;
}

/** The PR's changed files (the first page, 100), from the cache while its head is the same commit. */
async function prFiles(repo, pr, opts) {
  const key = `${repo.full}#${pr.number}@${pr.head?.sha}`;
  if (prFileCache.has(key)) return prFileCache.get(key);
  const files = ((await rest(`repos/${repo.full}/pulls/${pr.number}/files?per_page=100`, opts)) || []).map((f) => f?.filename).filter((f) => typeof f === "string");
  return remember(prFileCache, key, files);
}

/**
 * The open `pendulum/<n>` PR of an issue: from `known` (the PRs this tick's review pass already read, by issue; null
 * for none), else from one listing of the repository's open PRs, made at most once per call of this function's
 * result. Only PRs from this repository's own branches count: a fork's branch of the same name is no Pendulum PR.
 */
/**
 * The Objective a listed PR is Pendulum's for: the issue number of its `pendulum/<n>` head branch, when that branch is in
 * the repository itself (`repoFull`), not a fork's; 0 for any other PR.
 */
export const objectiveOfPr = (pr, repoFull) => (pr?.head?.repo?.full_name?.toLowerCase() === String(repoFull).toLowerCase() ? Number(/^pendulum\/(\d+)$/.exec(pr?.head?.ref || "")?.[1]) || 0 : 0);

export function prFinder(repo, opts, known = {}) {
  let listed = null;
  return async (n) => {
    if (Object.hasOwn(known, n)) return known[n];
    listed ??= rest(`repos/${repo.full}/pulls?state=open&per_page=100`, { ...opts, paginate: true }).then((all) => {
      const out = new Map();
      for (const pr of all || []) {
        const n = objectiveOfPr(pr, repo.full);
        if (n) out.set(n, pr);
      }
      return out;
    });
    return (await listed).get(n) ?? null;
  };
}

/**
 * The files Pendulum knows an Objective will change: its open PR's changed files (the first 100) and its plan comment's
 * `Files:` lines, joined; null when it has neither. An issue with no comments has no plan and no Pendulum PR (a PR
 * comes with progress comments), so it costs no read. `prOf` is a prFinder.
 */
export async function knownFiles(repo, issue, opts, prOf) {
  if (!(issue.comments > 0)) return { files: null, comments: [] };
  const all = await commentsOf(repo, issue, opts);
  const planned = plannedFiles(planOf(all, issue.number)?.text ?? "");
  const pr = await prOf(issue.number);
  const changed = pr ? await prFiles(repo, pr, opts) : [];
  const files = [...new Set([...changed, ...planned])].slice(0, FILES_MAX);
  return { files: files.length ? files : null, comments: all };
}

/** The overlap comment's marker: its kind (`rebasewait-<sibling>-<since, epoch s>`, `beside`, `cleared`), read by overlapOf. */
export const overlapMarker = (n, kind) => marker(n, "overlap", kind);

/**
 * Pendulum's own overlap comment on issue `n` among `comments`: {id, body, kind, on, since (ms), url}, or null. `own`:
 * whose comment counts (anyone can paste the marker): by default Pendulum's login, or before Pendulum knows its login, a
 * writer's (as upsertComment); `pendulum status` passes its own (finish-card.mjs pendulumOwn, the App's included).
 */
export function overlapOf(comments, n, own = (x) => (selfLogin() ? isSelf(x) : trustedAuthor(x))) {
  const prefix = marker(n, "overlap").replace(/ -->$/, ":");
  const c = (comments || []).find((x) => own(x) && (x.body || "").startsWith(prefix));
  if (!c) return null;
  const kind = /^([a-z]+)(?:-(\d+))?(?:-(\d+))? -->/.exec(c.body.slice(prefix.length));
  return { id: c.id, body: c.body, kind: kind?.[1] ?? null, on: kind?.[2] ? Number(kind[2]) : null, since: kind?.[3] ? Number(kind[3]) * 1000 : null, url: c.html_url ?? null };
}

/** Write issue `n`'s overlap comment as `kind` and `text` over `old` (overlapOf), unless it already says exactly that. */
async function say(repo, n, old, kind, text, opts, log) {
  const body = `${overlapMarker(n, kind)}\n${text}`;
  if (old?.body === body) return;
  await rest(old ? `repos/${repo.full}/issues/comments/${old.id}` : `repos/${repo.full}/issues/${n}/comments`, { ...opts, method: old ? "PATCH" : "POST", body: { body } }).catch((e) => log(`  #${n}: overlap comment: ${String(e.message).slice(0, 120)}`));
  commentCache.delete(`${repo.full}#${n}`);
}

/**
 * The dispatcher's pass (dispatch.mjs, after selectReady): `ready` the picks in pick order; `prs` the open PRs the
 * tick's review pass read, by issue; `landed` the Objectives whose PR the tick merged. Reads files only when a sibling
 * is active or two picks start together; a failed read leaves that Objective unknown (no note). Holds nothing: the
 * started ones' notes wait for the tick's final picks (announceStarts). Returns `{ready, notes, seen}` (siblingOrder;
 * `seen` the comments read, by issue).
 */
export async function orderSiblings(repo, { issues, statuses = {}, ready, prs = {}, autoMerge = true, landed = [] }, opts, { log = () => {} } = {}) {
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  const states = activeStates(autoMerge);
  // One whose PR this tick merged (`landed`) is still listed In review, but is gone as a sibling.
  const active = issues.filter((i) => states.has(statuses[i.number]) && !ready.includes(i.number) && !landed.includes(i.number));
  const pool = ready.map((n) => byNumber.get(n)).filter(Boolean);
  const none = { ready, notes: [], seen: {} };
  // Nothing to compare: no active sibling, and at most one pick.
  if (!pool.length || (!active.length && pool.length < 2)) return none;
  const prOf = prFinder(repo, opts, prs);
  const read = (issue) => readFiles(repo, issue, opts, prOf, log);
  const candidates = [];
  const seen = {};
  for (const issue of pool) {
    seen[issue.number] = await read(issue);
    candidates.push({ number: issue.number, files: seen[issue.number].files });
  }
  // Siblings are read only when some candidate's files are known: nothing can overlap an unknown one.
  const siblings = [];
  if (candidates.some((c) => c.files?.length)) for (const issue of active) siblings.push({ number: issue.number, state: statuses[issue.number], files: (await read(issue)).files });
  const { notes, ...order } = siblingOrder({ candidates, siblings, slots: pool.length });
  return { ...order, notes: notes.map((n) => ({ ...n, hold: autoMerge })), seen };
}

/** knownFiles, with a failed read taken as unknown files (and said in the log). */
const readFiles = (repo, issue, opts, prOf, log) =>
  knownFiles(repo, issue, opts, prOf).catch((e) => {
    log(`  #${issue.number}: its files are unread (${String(e.message).slice(0, 80)}); taken as unknown`);
    return { files: null, comments: null };
  });

/**
 * The PR record of a send-back's wait (sendBackOrder, `sendback-wait`): a comment whose first line is `<prefix><on>-<since, epoch s>[-u<sha>] -->` while it waits, with `-released`
 * before ` -->` once its wait is over (`-over` instead when a send-back's wait ended with nothing left to rebase: its
 * bound ends with it); `u<sha>[.<sha>...]` names the sibling heads that could not be fetched for a trial
 * merge, so the next tick that cannot fetch them either goes on without them. Released records stay: they keep the
 * Objective's first wait start (the bound is per Objective).
 */
const recordPrefix = (n, kind) => marker(n, kind).replace(/ -->$/, ":");

/** The newest record of `kind` on a PR among its comments (Pendulum's own, or one by a writer who can push). */
function waitRecordOf(comments, n, kind) {
  const prefix = recordPrefix(n, kind);
  const c = [...(comments || [])].reverse().find((x) => trustedAuthor(x) && String(x.body || "").startsWith(prefix));
  const m = c && /^(\d+)-(\d+)(?:-u([0-9a-f]{40}(?:\.[0-9a-f]{40})*))?(-released|-over)? -->/.exec(c.body.slice(prefix.length));
  return m ? { id: c.id, on: Number(m[1]), since: Number(m[2]) * 1000, unread: m[3] ? m[3].split(".") : [], released: !!m[4], over: m[4] === "-over", at: Date.parse(c.updated_at || c.created_at) || null } : null;
}

/**
 * The PR's sendback-wait record (sendBackOrder) among its comments: `{id, on, since (ms), unread, released, over, at (ms,
 * its last write)}`, or null. Pendulum's own, or one by a writer who can push.
 */
export const rebaseWaitOf = (comments, n) => waitRecordOf(comments, n, "sendback-wait");

/**
 * A wait record's first line after its prefix (waitRecordOf's form): `<on>-<since, epoch s>`, `-u<sha>...` for the
 * sibling heads it could not fetch, then `-over` or `-released` once its wait is over.
 */
export const recordHead = ({ on, since, unread = [], released = false, over = false }) => `${on}-${Math.floor(since / 1000)}${unread?.length ? `-u${unread.join(".")}` : ""}${over ? "-over" : released ? "-released" : ""} -->`;

/** Write issue `n`'s PR record of `kind` (waitRecordOf's form), over Pendulum's earlier one. */
function writeRecord(repo, n, prNumber, kind, wait, text, opts) {
  return upsertComment(repo, prNumber, recordPrefix(n, kind), text, opts, { head: recordHead(wait) });
}

/** Whether a trusted comment among `comments` starts with marker `mark` (any id after it). */
const hasMark = (comments, mark) => (comments || []).some((c) => trustedAuthor(c) && String(c.body || "").split("\n").some((l) => l.startsWith(mark.replace(/ -->$/, ":"))));
/** Whether issue `n`'s PR was handed to review before (its worker's validated or handed-off marker, on any head). */
const handedOff = (comments, n) => hasMark(comments, marker(n, "validated")) || hasMark(comments, marker(n, "handed-off"));

/**
 * What sibling `n`'s own review waits for, from its PR's `comments`, or null: a record counts only while it is current.
 * A third-party wait (waitOf) is current on the PR's head (`pr`) and before its bound (waitUntil); an account wait
 * (accountWaitOf) while no review label went on since it was written; and either only while the review label's latest
 * time (read only when a record is there) is not after it, as the dispatcher's own resumes read them (waitState,
 * accountWaitResume): a record left behind once its wait was over says nothing about when the sibling merges. A label
 * history that cannot be read counts no record: the sibling is judged as if its review did not wait.
 */
async function waitingCause(repo, n, pr, comments, opts, now) {
  const third = waitOf(comments, n);
  const account = accountWaitOf(comments, n);
  const liveThird = third && third.sha === pr.head?.sha && now < waitUntil(third) ? third : null;
  if (!liveThird && !account) return null;
  const labelled = await objectiveLabeledAt(repo, pr.number, REVIEW_LABEL, opts).then((at) => (at ? Date.parse(at) : -Infinity), () => null);
  if (labelled === null) return null;
  if (liveThird && !(labelled >= liveThird.updatedAt)) return "its review waits for a third-party reviewer";
  if (account && !(account.at && labelled > Date.parse(account.at))) return "its review waits for one account label";
  return null;
}

/** A sibling's PR, its records and what its own review waits for now (waitingCause), read once per `memo`. */
function siblingState(repo, n, opts, prOf, memo, now = Date.now()) {
  if (!memo.has(n))
    memo.set(
      n,
      (async () => {
        const pr = await prOf(n);
        if (!pr) return { pr: null, record: null, rebaseWait: null, cause: null };
        const comments = await listComments(repo, pr.number, opts);
        const cause = await waitingCause(repo, n, pr, comments, opts, now);
        return { pr, ...siblingRecords(comments, n), cause };
      })(),
    );
  return memo.get(n);
}

/**
 * What sibling `n`'s PR `comments` say of it (siblingState): its send-back's record (`rebaseWait`), and `sentBack`,
 * whether it was handed to review before (its validated or handed-off marker) and sent back for a rebase (its rebase marker).
 */
export const siblingRecords = (comments, n) => ({ rebaseWait: rebaseWaitOf(comments, n), sentBack: handedOff(comments, n) && hasMark(comments, marker(n, "rebase")) });

/** A wait's cause when sibling heads could not be fetched. */
const unreadCause = (unread) => `${unread.length > 1 ? `${unread.length} sibling heads` : "its head"} could not be fetched for a trial merge`;

/** The release order of siblings (sendBackOrder): priority, then number. */
export const byRelease = (a, b) => priorityOf(a) - priorityOf(b) || a.number - b.number;

/**
 * The trial merge of `head` with a sibling's `theirs` as a step (`{check: "trial", scope, head, theirs}`: `scope`, whose
 * judgement it counts toward, siblingTrials scope): `{conflict, files}`, or `{unread: theirs}` when the server did not
 * have the sibling's head (a push in flight, a branch moved), or null when that same head could not be fetched last time
 * either (`skip`, the heads the waiting PR's record names): it is left out. Anything else unread throws.
 */
function* trialSteps(scope, head, theirs, skip = []) {
  try {
    return yield { check: "trial", scope, head, theirs };
  } catch (e) {
    if (!(e instanceof TrialUnread) || !e.missing.includes(theirs) || e.missing.includes(head)) throw e;
    return skip.includes(theirs) ? null : { unread: theirs };
  }
}

/**
 * The I/O of this file's steps: `{check: "stuck", issue}` asks `stuck`; `{check: "trial", scope}` merges in that scope of
 * `trials()` (a siblingTrials, one scope per `scope` key); `{read: "pr", n}` asks `prOf`; `{read: "sibling", n}` reads
 * siblingState, once per `memo`; `{read: "note", issue}` the issue's comments (commentsOf); `{write: "note"}` writes the
 * overlap comment (say); the rest are the GitHub reads and writes they name.
 */
function overlapIO(repo, opts, { prOf = null, memo = new Map(), trials = null, stuck = () => false, log = () => {}, now = Date.now() } = {}) {
  const scopes = new Map();
  return (s) => {
    if (s.check === "stuck") return stuck(s.issue);
    if (s.check === "trial") {
      if (!scopes.has(s.scope)) scopes.set(s.scope, trials().scope());
      return scopes.get(s.scope).conflicts(s.head, s.theirs);
    }
    if (s.read === "pr") return prOf(s.n);
    if (s.read === "sibling") return siblingState(repo, s.n, opts, prOf, memo, now);
    if (s.read === "note") return commentsOf(repo, s.issue, opts);
    if (s.write === "record") return writeRecord(repo, s.n, s.pr, s.kind, s.wait, s.text, opts);
    if (s.write === "note") return say(repo, s.n, s.old, s.kind, s.text, opts, log);
    throw new Error(`no such step: ${JSON.stringify(s)}`);
  };
}

/** Issue `issue`'s old overlap comment, as steps (its comments read, a failed read none: null). */
function* oldNote(issue) {
  try {
    return overlapOf(yield { read: "note", issue }, issue.number);
  } catch {
    return null;
  }
}

/**
 * When a send-back wait's bound counts from (sendBackOrder), at `now`: the start of the Objective's wait still running
 * (its sendback-wait record not released), else of the last one, when it ended within WAIT_MAX_MS; else now. A wait
 * that ended with nothing left to rebase (`over`: the conflict went away) ends the bound: a new wait starts now.
 */
export function waitStart({ rebaseWait = null }, now = Date.now(), waitMaxMs = WAIT_MAX_MS) {
  if (rebaseWait && !rebaseWait.released) return rebaseWait.since;
  if (rebaseWait && !rebaseWait.over && rebaseWait.at && now - rebaseWait.at < waitMaxMs) return rebaseWait.since;
  // A new wait starts at the second its record can name.
  return Math.floor(now / 1000) * 1000;
}

/**
 * The dispatcher's send-backs (dispatch.mjs, #366): `dirty` the In-review PRs this tick sends back for a rebase (each
 * `{issue, pr, rebaseWait}`, staleDecision "rebase", with the PR's record); `issues`, `statuses` and `landed` the
 * tick's; `stuck(s)` whether a sibling will merge
 * nothing soon (two account labels, a usage-limit hold, red checks, a person took it out of the merge queue); a sibling
 * whose own review waits now (waitingCause: a third-party reviewer, an account label) will not either. Each dirty PR, in the release order
 * (priority, then number), is sent back unless a sibling ahead of it would make it conflict again once that sibling
 * merges: one earlier in the release order that is In review or Running the send-back rebase of a PR that went to
 * review, whose head conflicts with this PR's head by a trial merge against the
 * default branch. Such a PR waits, at most WAIT_MAX_MS from waitStart: rebased now, it would be rebased again after that
 * merge. The order is fixed, so no two wait on each other. A sibling head that cannot be fetched holds it once (its
 * record names the head), then is left out. When the trial merges cannot be computed (past TRIALS.max, a fetch that
 * fails), the release order alone decides: the first dirty PR goes back and the later ones wait. Returns the dirty PRs
 * in the release order, each with `wait` (`{on, files, since, unread, cause}`, or null: sent back) and `since`.
 */
export async function sendBackOrder(repo, { dirty, issues, statuses = {}, landed = [], stuck = () => false, prOf, memo = new Map(), trials, waitMaxMs = WAIT_MAX_MS }, opts, { log = () => {}, now = Date.now() } = {}) {
  return drive(sendBackSteps({ dirty, issues, statuses, landed, waitMaxMs }, { log, now }), overlapIO(repo, opts, { prOf, memo, trials: () => trials, stuck, log, now }));
}

/**
 * Whether sibling `s`, earlier in the release order than a dirty PR and conflicting with its head, holds its send-back
 * (sendBackOrder), from what its PR says (siblingState: `sentBack`; `cause`, why its own review waits now) and `state`,
 * its state: not while its own review waits (a third-party reviewer, an account label); Running, only while it rebases a
 * PR that went to review (its send-back).
 */
export function sendBackVerdict({ cause = null, state, sentBack = false }) {
  if (cause) return false;
  return !(state === "Running" && !sentBack);
}

/**
 * sendBackOrder as steps (steps.mjs; per sibling: stuck, pr, trial, sibling), its whole decision; each
 * dirty PR's trial merges are a scope of their own (its issue's number). Returns what sendBackOrder says, each with
 * `gaveUp` too: its wait passed `waitMaxMs` from waitStart, so it goes back now whatever is ahead.
 */
export function* sendBackSteps({ dirty, issues, statuses = {}, landed = [], waitMaxMs = WAIT_MAX_MS }, { log = () => {}, now = Date.now() } = {}) {
  const sorted = [...dirty].sort((a, b) => byRelease(a.issue, b.issue));
  const out = [];
  for (const [i, d] of sorted.entries()) {
    const head = d.pr?.head?.sha;
    const since = waitStart({ rebaseWait: d.rebaseWait }, now, waitMaxMs);
    let wait = null;
    if (now - since < waitMaxMs) {
      // This PR's own trial merges (its scope of the tick's), and the sibling heads its record says could not be fetched.
      const skip = d.rebaseWait && !d.rebaseWait.released ? d.rebaseWait.unread : [];
      const unread = [];
      let first = null;
      try {
        const earlier = issues.filter((s) => s.number !== d.issue.number && byRelease(s, d.issue) < 0 && !landed.includes(s.number) && ["In review", "Running"].includes(statuses[s.number])).sort(byRelease);
        for (const s of head ? earlier : []) {
          if (yield { check: "stuck", issue: s }) continue;
          const theirs = yield { read: "pr", n: s.number };
          if (!theirs?.head?.sha || theirs.draft) continue;
          const r = yield* trialSteps(d.issue.number, head, theirs.head.sha, skip);
          if (!r || (!r.unread && !r.conflict)) continue;
          const { sentBack, cause } = yield { read: "sibling", n: s.number };
          if (!sendBackVerdict({ cause, state: statuses[s.number], sentBack })) continue;
          if (r.unread) {
            unread.push(r.unread);
            first ??= s.number;
            continue;
          }
          wait = { on: s.number, files: r.files, since, unread, cause: null };
          break;
        }
        if (!wait && unread.length) wait = { on: first, files: [], since, unread, cause: unreadCause(unread) };
      } catch (e) {
        // Unread: the release order alone. The first dirty PR goes back; a later one waits for the one before it.
        log(`  #${d.issue.number}: its trial merges with the siblings ahead are unread (${String(e?.message || e).slice(0, 120)}); the release order decides`);
        wait = i === 0 ? null : { on: sorted[i - 1].issue.number, files: [], since, unread: [], order: true, cause: "the trial merges could not be computed this tick, so the release order decides" };
      }
    }
    out.push({ ...d, wait, since, gaveUp: now - since >= waitMaxMs });
  }
  return out;
}

/**
 * A conflicting PR's send-back waiting (sendBackOrder): its sendback-wait record on the PR (unless it already says this)
 * and the note on its issue, both written only when their text changed. A failed write throws.
 */
export async function sayRebaseWait(repo, { issue, prNumber, wait, record }, opts, { log = () => {}, waitMaxMs = WAIT_MAX_MS } = {}) {
  const head = { on: wait.on, since: wait.since, unread: wait.unread ?? [] };
  if (!record || record.released || record.on !== head.on || record.since !== Math.floor(head.since / 1000) * 1000 || record.unread.join(".") !== head.unread.join(".")) await writeRecord(repo, issue.number, prNumber, "sendback-wait", head, `Pendulum: ${rebaseWaitReason(wait)}.`, opts);
  const comments = await commentsOf(repo, issue, opts).catch(() => null);
  await say(repo, issue.number, overlapOf(comments, issue.number), `rebasewait-${wait.on}-${Math.floor(wait.since / 1000)}`, rebaseWaitNote(wait, prNumber, waitMaxMs), opts, log);
}

/**
 * A send-back wait that is over: its sendback-wait record released and the issue's note cleared. `how`: "sent" (sent
 * back now), "gaveUp" (sent back at WAIT_MAX_MS) or "over" (the PR conflicts no more, or left review: nothing to rebase).
 */
export async function clearRebaseWait(repo, { issue, prNumber, record, how = "sent" }, opts, { log = () => {}, waitMaxMs = WAIT_MAX_MS } = {}) {
  await drive(clearSteps({ issue, prNumber, record, how }, { waitMaxMs }), overlapIO(repo, opts, { log }));
}

/**
 * clearRebaseWait as steps: `{write: "record"}`, the sendback-wait record released (`over` for "over"); the issue's
 * comments (`{read: "note"}`); and `{write: "note"}`, the note cleared, only when it says the rebase waits.
 */
export function* clearSteps({ issue, prNumber, record, how = "sent" }, { waitMaxMs = WAIT_MAX_MS } = {}) {
  const text = { sent: `this Objective's rebase no longer waits for #${record.on}; it rebases now`, gaveUp: `this Objective's rebase stopped waiting for #${record.on} after ${hours(waitMaxMs)} h, the longest Pendulum holds one for a sibling; it rebases now`, over: `this Objective's PR no longer waits for #${record.on} to rebase: it conflicts no more, or left review` }[how];
  yield { write: "record", n: issue.number, pr: prNumber, kind: "sendback-wait", wait: { on: record.on, since: record.since, unread: record.unread, released: true, over: how === "over" }, text: `Pendulum: ${text}.` };
  const old = yield* oldNote(issue);
  if (old?.kind === "rebasewait") yield { write: "note", n: issue.number, old, kind: "cleared", text: `Pendulum: ${text}.` };
}

/**
 * The notes of the Objectives this tick starts (`started`, the dispatcher's final picks, after every later hold):
 * `order`'s light-overlap notes (orderSiblings, or null when it did not run), and for a pick whose earlier waits
 * comment is still up, that it no longer waits. A pick's comments are read only when `order` did not read them and
 * it has any (a quiet tick that started what used to wait).
 */
export async function announceStarts(repo, { started, issues, order = null }, opts, { log = () => {} } = {}) {
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  for (const n of started) {
    const issue = byNumber.get(n);
    if (!issue) continue;
    const comments = order?.seen?.[n]?.comments ?? (await commentsOf(repo, issue, opts).catch(() => null));
    const old = overlapOf(comments, n);
    const note = order?.notes?.find((x) => x.number === n);
    if (note) await say(repo, n, old, "beside", besideNote(note, note.hold), opts, log);
    else if (old?.kind === "rebasewait") await say(repo, n, old, "cleared", clearedNote(old.on), opts, log);
  }
}
