// Sibling Objectives that change the same files (#277, #340, #365, #366, #906, #1101). Every Objective with work to write
// starts: a work stage started beside a sibling costs at most one rebase later, while holding it holds the whole stage.
// Every hand-off goes to review when it is ready, sibling or not: the review does not depend on the merge order, only
// the merge does. What waits is the merge, and a conflicting PR's rebase, by the merge order (orderSteps): among
// Pendulum's PRs the highest priority merges first, and within one the PR that became ready first. A PR whose head conflicts with a sibling's ahead of it in
// that order waits while the sibling moves, then rebases once and its review covers only the change since its covered
// head; where the default branch requires up-to-date branches and has no merge queue, every PR waits its turn. Whether
// two heads conflict is a trial merge of the two (git merge-tree in a scratch mirror, siblingTrials), never a count of
// shared files. A start beside a sibling that shares files says so on the issue. Files come only from structure
// Pendulum already has: an open PR's changed files (GitHub's list) and the files the plan comment records from
// plan.json's items (ledger.mjs planFilesLine), never the plan's prose. An Objective with neither (a first run before
// its plan) has unknown files: it overlaps nothing at its start.
import { getCommit, getIssue, githubNow, inMergeQueue, labelRequest, listComments, listIssuesByLabel, listReviews, listTimeline, onDefaultBranch, openPrStates, rest } from "./github.mjs";
import { backend } from "./backend.mjs";
import { planOf } from "./handoff.mjs";
import { PRIORITIES } from "./issue-meta.mjs";
import { sameRepo, HOLD_LABEL, REVIEW_LABEL, STATE_LABELS, isPendulumAppBot, lastRecord, learnPendulumApp, marker, markerRecord, movedIn, movedLine, movesUnion, priorityOf, quietRef, recordLine, selfLogin, trustedAuthor, updateBranchHead } from "./logic.mjs";
import { exitsOf, leaseOf, recordAuthor } from "./reconcile.mjs";
import { DRAFT_LABEL } from "./activation.mjs";
import { RESTART_LABEL } from "./stop.mjs";
import { trialMerges } from "./outbox.mjs";
import { drive } from "./steps.mjs";
import { waitOut } from "./moment.mjs";
import { noteWait } from "./tick-reads.mjs";

/** At most this many paths are kept per Objective: a plan or a PR past it is read as its first ones. */
export const FILES_MAX = 200;
/**
 * The new trial merges one PR's judgement computes at most (a merge order's check): a pair of heads already merged in
 * this process is read from its cache and counts nothing, and each PR has its own bound, so early PRs never use up a
 * later one's. A bound on one PR's git work, not a judgement: past it, a pair is unread. `max` is settable (tests).
 */
export const TRIALS = { max: 50 };

/**
 * The states of the siblings a starting Objective's note names: Running (a worker is on it), and In review only when
 * Pendulum merges reviewed PRs itself (`autoMerge`); without that, an In-review PR waits for a person, as long as they take.
 */
export const activeStates = (autoMerge) => new Set(autoMerge ? ["Running", "In review"] : ["Running"]);


/** The paths both lists name, sorted. */
export function sharedFiles(a, b) {
  const other = new Set(b || []);
  return [...new Set(a || [])].filter((p) => other.has(p)).sort();
}

/**
 * The notes (pure): `candidates` are the Objectives that may start, in pick order, each `{number, files}` (null:
 * unknown); `siblings` the active ones, each `{number, files, state}`; `slots` how many start. Every candidate starts
 * while slots last, overlap or not: an Objective with known files has a plan, so its work stage has work of its own to
 * write, and waiting holds that whole stage where starting costs at most one rebase (its merge waits instead, in the
 * merge order: orderSteps). One that shares files with a sibling, or an earlier starter of this tick, gets a note naming them.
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

/**
 * The overlap comment's text on an Objective that starts beside siblings it shares files with; `hold` when Pendulum
 * merges, so the merge order holds a PR whose change conflicts with one ahead of it.
 */
export function besideNote(n, hold = false) {
  const each = n.with.map((o) => `${quietRef(o.number)} (${list(o.shared, 3)})`).join("; ");
  const wait = hold ? " Each is reviewed when it is ready; where their changes conflict, the one of lower priority, or of the same priority and ready second, waits to merge while the other can, then rebases once and its review covers only that rebase's change." : "";
  return `Pendulum: this Objective starts beside ${each}, which change some of the same files. Whichever merges second rebases onto the other when they conflict; each rebase and its cost show in that stage's progress comment.${wait}`;
}

/** The overlap comment's text once a waiting Objective's wait is over. */
export const clearedNote = (on) => `Pendulum: this Objective no longer waits for ${quietRef(on)}.`;

/** The note that replaces an order note `old` (overlapOf, a DRIVE_KINDS one) once Pendulum no longer drives the PR: `{kind, text}`. */
const clearedOf = (n, old) => (WAIT_KINDS.includes(old.kind) ? { kind: `cleared-${old.on}`, text: clearedNote(old.on) } : { kind: `cleared-${n}`, text: `Pendulum: no stage of this Objective runs and Pendulum is not merging its PR now, so no other PR waits for it in the merge order.` });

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
 * Trial merges of PR heads for one dispatcher tick or one merge pass (outbox.mjs trialMerges, in this process's scratch mirror).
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
      /** Fetches these heads together, before the merges that need them. */
      heads: (shas) => box.fetch(shas),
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
export const objectiveOfPr = (pr, repoFull) => (sameRepo(pr?.head?.repo?.full_name, repoFull) ? Number(/^pendulum\/(\d+)$/.exec(pr?.head?.ref || "")?.[1]) || 0 : 0);

export function prFinder(repo, opts, known = {}) {
  let listed = null;
  const load = () => {
    if (listed) return listed;
    const { read } = labelRequest(repo);
    listed = rest(`repos/${repo.full}/pulls?state=open&per_page=100`, { ...opts, paginate: true }).then((all) => {
      const out = new Map();
      for (const pr of all || []) {
        const n = objectiveOfPr(pr, repo.full);
        if (n) out.set(n, read(pr));
      }
      return out;
    });
    return listed;
  };
  const find = async (n) => (Object.hasOwn(known, n) ? known[n] : ((await load()).get(n) ?? null));
  /** Every open PR of Pendulum's from the same one listing, each `{issue, pr}`: the merge order's "open-prs" answer. */
  find.all = async () => [...(await load())].map(([issue, pr]) => ({ issue, pr }));
  return find;
}

/**
 * The files Pendulum knows an Objective will change: its open PR's changed files (the first 100) and the files its plan
 * comment records from plan.json (handoff.mjs planOf `files`), joined; null when it has neither. An issue with no comments has no plan and no Pendulum PR (a PR
 * comes with progress comments), so it costs no read. `prOf` is a prFinder.
 */
export async function knownFiles(repo, issue, opts, prOf) {
  if (!(issue.comments > 0)) return { files: null, comments: [] };
  const all = await commentsOf(repo, issue, opts);
  const pr = await prOf(issue.number);
  return { files: filesKnown(pr ? await prFiles(repo, pr, opts) : [], all, issue.number), comments: all };
}

/** The files of knownFiles: the PR's `changed` files and those issue `n`'s plan comment records, in `comments`, joined; null with neither. */
export const filesKnown = (changed, comments, n) => {
  const files = [...new Set([...changed, ...(planOf(comments, n)?.files ?? [])])].slice(0, FILES_MAX);
  return files.length ? files : null;
};

/**
 * The overlap comment's marker: its kind (`beside`, `cleared-<sibling>`, or the merge order's
 * `<DRIVE_KINDS>-<sibling, or the Objective itself>-<since, epoch s>-<that one's PR>-<the PR's head>`), read by overlapOf.
 */
export const overlapMarker = (n, kind) => marker(n, "overlap", kind);

/**
 * Pendulum's own overlap comment on issue `n` among `comments`: {id, body, kind, on, since (ms), pr, head, url}, or null.
 * `own`: whose comment counts (anyone can paste the marker): by default Pendulum's own record on any route
 * (reconcile.mjs recordAuthor: this process's login, Pendulum's App, or a writer's, as a local loop writes), or before
 * Pendulum knows its login, a writer's (as upsertComment); `pendulum status` passes its own (finish-card.mjs pendulumOwn).
 */
export function overlapOf(comments, n, own = (x) => (selfLogin() ? recordAuthor(x) : trustedAuthor(x))) {
  const prefix = marker(n, "overlap").replace(/ -->$/, ":");
  const c = (comments || []).find((x) => own(x) && (x.body || "").startsWith(prefix));
  if (!c) return null;
  const kind = /^([a-z]+)(?:-(\d+))?(?:-(\d+))?(?:-(\d+))?(?:-([0-9a-f]{40}))? -->/.exec(c.body.slice(prefix.length));
  return { id: c.id, body: c.body, stored: c.stored ?? c.body, kind: kind?.[1] ?? null, on: kind?.[2] ? Number(kind[2]) : null, since: kind?.[3] ? Number(kind[3]) * 1000 : null, pr: kind?.[4] ? Number(kind[4]) : null, head: kind?.[5] ?? null, url: c.html_url ?? null };
}

/**
 * Issue `n`'s overlap comment as `kind` and `text`, replacing `old` (overlapOf): the record of GitHub's update-branch
 * calls that `old` carries (logic.mjs movedIn, recordMove) goes on with it, whatever the note now says.
 */
/** The body of `old` (overlapOf) as GitHub has it, which a write compares with: withWrites may pass on a fuller copy. */
const storedOf = (old) => old?.stored ?? old?.body;
export const noteBody = (n, kind, text, old) => withMoves(`${overlapMarker(n, kind)}\n${text}`, movedIn(old?.body));

/** Write issue `n`'s overlap comment as `kind` and `text` over `old` (overlapOf), unless it already says exactly that. */
async function say(repo, n, old, kind, text, opts, log) {
  const body = noteBody(n, kind, text, old);
  if (storedOf(old) === body) return;
  const c = await rest(old ? `repos/${repo.full}/issues/comments/${old.id}` : `repos/${repo.full}/issues/${n}/comments`, { ...opts, method: old ? "PATCH" : "POST", body: { body } }).catch((e) => log(`  #${n}: overlap comment: ${String(e.message).slice(0, 120)}`));
  commentCache.delete(`${repo.full}#${n}`);
  if (c?.id) written.set(`${repo.full}#${n}`, c);
  // Another PR's wait on this one may be over: it is driven no more (driving: its own rebase now waits, say), or it was
  // finished and goes back to work (canMerge).
  const left = (kinds) => kinds.includes(old?.kind) && !kinds.some((k) => kind.startsWith(`${k}-`));
  if (left(DRIVE_KINDS.filter((k) => !REBASE_WAITS.includes(k))) || left(FINISHED_KINDS)) released += 1;
}

// This process's own overlap notes as written, by issue: a read made before the write (a tick's comments, read once at
// its start) is given them in place of the old one (withWrites), so a later PR of the same tick reads what was decided.
const written = new Map();
/** A comment's `body` with its `moved` record (logic.mjs movedLine) replaced by one of `moves`, or none for no moves. */
const withMoves = (body, moves) => {
  const kept = String(body ?? "").split("\n").filter((l) => !markerRecord(l, "moved")).join("\n");
  return moves.length ? `${kept}\n${movedLine(moves)}` : kept;
};
/**
 * `comments` as read, with this process's own note `c` (as written) laid over issue `n`'s note they hold, unless
 * GitHub's is strictly newer by `updated_at` (another process wrote it since: a stage's, another loop's). Either way the
 * copy passed on carries every move recorded on either (logic.mjs movesUnion): GitHub's `updated_at` is to the second,
 * so a write in the same second as this process's own can lose the tie, and its record must not go with it.
 */
export const laidOver = (c, comments, n) => {
  if (!c || !comments) return comments;
  const old = overlapOf(comments, n);
  const read = comments.find((x) => x.id === old?.id) ?? null;
  const newer = Date.parse(read?.updated_at) > Date.parse(c.updated_at);
  const note = newer ? read : c;
  const moves = movesUnion(movedIn(read?.body), movedIn(c.body));
  // `stored`: the body as GitHub has it, which a write compares with (say, orderNote), so the union is written back.
  const merged = movesUnion(movedIn(note.body)).length === moves.length ? note : { ...note, body: withMoves(note.body, moves), stored: note.body };
  return [...comments.filter((x) => x.id !== c.id && x.id !== old?.id), merged];
};
const withWrites = (repo, n, comments) => laidOver(written.get(`${repo.full}#${n}`), comments, n);
/**
 * The overlap note `old` (overlapOf) with `move` added to its `moved` record, each move once and as movedIn reads it
 * back, so the note's next rewrite finds the record unchanged (recordMove).
 */
export const movedNote = (old, move) => withMoves(old.body, movesUnion(movedIn(old.body), movedIn(movedLine([move]))));
/**
 * Record `move` (logic.mjs movedIn: GitHub's update-branch of Objective `n`'s PR, which the dispatcher asked) on the
 * issue's overlap note, read fresh, as Pendulum's record of it (#1127, updates.mjs): the note the merge order's gate
 * keeps before every branch update (act.mjs ordered). True once written; false when there is no note of Pendulum's own
 * to carry it (without `auto_merge` no gate writes one), and nothing is written.
 */
export async function recordMove(repo, n, move, opts) {
  const old = overlapOf(withWrites(repo, n, await listComments(repo, n, { ...opts, fresh: true })), n);
  if (!old) return false;
  const c = await rest(`repos/${repo.full}/issues/comments/${old.id}`, { ...opts, method: "PATCH", body: { body: movedNote(old, move) } });
  commentCache.delete(`${repo.full}#${n}`);
  if (c?.id) written.set(`${repo.full}#${n}`, c);
  return true;
}

// How many times this process ended a note that said Pendulum drives a PR (orderReleases): a PR held this tick may go now.
let released = 0;
/** How many order notes this process has ended (say): the dispatcher arms a retry wake when it ended one while a PR waited. */
export const orderReleases = () => released;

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

// ------------------------------------------------------------------ the merge order (#1101)
//
// Among Pendulum's PRs, the one whose Objective has the highest priority merges first (its own label, by the rank the start
// order gives it, logic.mjs priorityOf: P0, P1, P2, then none, #1713), and within one priority the one that became ready
// first. Ready is when the PR was first handed to review (placeAt): GitHub keeps that event, so a rebase, a fix pass or a
// review again never moves the PR's place within its priority, and a PR whose first review ended on a conflict, with
// nothing posted, has its place too (#1642). The priority the start order lends to what others wait for (startRanks) is
// not counted: a merge-order wait would then change the order it came from. A PR
// waits for a sibling only on positive, current evidence, and only when their heads conflict by a trial merge; where the
// default branch's rules require up-to-date branches and it has no merge queue, every PR waits its turn (`turns`),
// conflict or not, since any merge puts every other PR behind.
//
// A merge waits only for a sibling ahead that can merge now (canMerge, #1657): Pendulum's own record says it is merging
// it at its current head, or that it waits for one that no longer can. For an enqueue behind a P0, its queue
// entry is also current evidence on every route (#1830). Two PRs that conflict cost one rebase whichever
// goes first, so a finished PR gains nothing by waiting for one that is red, in review, being fixed or rebased, or that
// itself waits for a third: each of those is overtaken, and one rebase later takes in everything merged meanwhile. An
// overtaken PR keeps its place, and that rebase does not count toward rebase_limit (session.mjs rebaseSeen), so being
// overtaken never Blocks it.
//
// A rebase waits for any conflicting sibling ahead that Pendulum drives (driving: a stage runs on it, its own record
// says it is merging or rebasing it at its current head, or its review is owed), else it would be rebased again once
// that one merged; and for a later conflicting one, of a lower priority too, that is queued or can merge now, which goes
// into the one rebase; but for none that finished after that wait began. So a PR never waits for one of a lower priority
// that is being worked on, reviewed or fixed. One ahead whose own rebase waits in the order holds nothing (REBASE_WAITS,
// #1720): it conflicts, and nothing works on it until that wait ends. Its one rebase then takes in what merged meanwhile.
//
// Anything else holds nothing: a sibling that stopped (a Block, a Question, Draft, a restart, a close), waits on a person
// or on the default branch, or is paused, and one whose state or labels are unread or stale. The worst case is then a rebase the
// order would have spared, never a wait no fact ends. The order is total (priority, ready, then the issue number). A merge waits
// only for one ahead that can merge, and that one waits on none; a rebase that waits for a later PR waits for one whose
// merge waits on no rebase. So on one reading of the labels no PRs wait on each other. Every pass reads the labels again,
// so a changed priority counts from each PR's next pass on. Where two passes read them on either side of a change, a PR
// ahead by the new labels may still have the note that it waits for this one, by the old: it then holds nothing here
// (REBASE_WAITS, `asker`), and its own next pass lets it go. Every route decides by the same steps (gateSteps): the
// merge pass before a merge or an enqueue (session.mjs mergeSteps, which then records what it decided: orderSettleSteps),
// and act.mjs before every branch update and every send-back's rebase. PRs Pendulum did not open are outside the order.

/** The overlap note's kinds that say the Objective waits in the merge order (orderNote); `pendulum status` reads them. */
export const WAIT_KINDS = Object.freeze(["rebasewait", "queuewait", "mergewait", "turnwait"]);

/**
 * The sibling Objective `issue`'s own overlap note among `comments` says it waits for in the merge order (WAIT_KINDS):
 * `{issue, pr}` (that sibling and its PR), or null. Read before an update the order lets go (act.mjs), it is what the
 * PR waited for until then (updates.mjs). A rebase let go starts only once a slot is free, maybe ticks later: its
 * `rebasing` note keeps what it waited for (orderNote's `waited` record), read while the PR's head is still `head` (#1642).
 */
export const orderWaitOn = (comments, issue, head = null) => {
  const w = overlapOf(comments, issue);
  if (w?.kind === "rebasing") return head && w.head === head ? lastRecord(w.body, "waited") : null;
  return WAIT_KINDS.includes(w?.kind) && w.on ? { issue: w.on, pr: w.pr ?? null } : null;
};

/**
 * The overlap note's kinds that record Pendulum driving the Objective's PR at the head the note names (orderNote):
 * merging it (`merging`: the merge pass, with nothing ahead, or in the queue, or waiting on its checks), sending it
 * back for a rebase (`rebasing`), or keeping it in the order behind a sibling (WAIT_KINDS). The merge pass ends it when
 * the merge waits on a person (orderSettleSteps); a later head, or a stage that ended otherwise than delivered, makes it
 * stale (driving).
 */
export const DRIVE_KINDS = Object.freeze(["merging", "rebasing", ...WAIT_KINDS]);

/**
 * The merge pass's answers (session.mjs mergeSteps) under which Pendulum is merging the PR: its note says so
 * (orderSettleSteps). A "pending" one is merging only while it waits on the reviewed head's checks (session.mjs
 * mergeSteps' `report.checks`): any other "pending" is a read to try again, which says nothing.
 */
export const MERGING_ANSWERS = Object.freeze(["queued", "in-queue", "queue-wait", "order-wait", "behind"]);
/**
 * The merge pass's answers that wait on a person (a person took the PR out of the queue; a thread a person started; a
 * red default branch's issue, #1242, which a person's fix closes): Pendulum no longer drives the PR, and nothing else
 * says so (no label, no stage, no exit record), so the pass ends its note, and no sibling (the red's own fix among them)
 * waits for it in the merge order. Every other answer leaves the note to what follows it: a Block or a stop is a label, a review again the review
 * label and its stage, a fix pass its stage and exit record, a conflict the send-back's note (act.mjs).
 */
const PERSON_ANSWERS = new Set(["held", "person-threads", "red-wait"]);

/** The order note's kinds that say the PR conflicts and its rebase waits in the order: Pendulum's, but idle, so it holds no other PR (driving). */
const REBASE_WAITS = Object.freeze(["rebasewait", "queuewait"]);

/** The exit records (reconcile.mjs EXIT_KINDS) after which Pendulum still drives the Objective: any other one (paused, waiting, blocked, ...) ends what came before it. */
const GOING_EXITS = new Set(["delivered", "answered", "followed", "resumed"]);

/**
 * When Objective `issue`'s PR became ready, from that PR's `reviews` (GitHub's list): its earliest review by Pendulum
 * (one carrying the `pendulum:<issue>:review` marker, by Pendulum on any route: this process's login, someone who can
 * push, as a local loop writes, or Pendulum's own App's bot, logic.mjs isPendulumAppBot), in ms, or null when it has
 * none yet.
 */
export function readyAt(reviews, issue) {
  const times = (reviews || []).filter((r) => (trustedAuthor(r) || isPendulumAppBot(r)) && String(r.body || "").includes(marker(issue, "review"))).map((r) => Date.parse(r.submitted_at)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

/**
 * When Objective `issue`'s PR took its place in the merge order, in ms: the first time its review was asked for (the
 * review label's first `labeled` event in the PR's timeline `events`), or its first review by Pendulum (readyAt) where
 * that came first or no label ever asked. Null when neither has happened.
 */
export function placeAt(events, reviews, issue) {
  const asked = (events || []).filter((e) => e?.event === "labeled" && e.label?.name === REVIEW_LABEL).map((e) => Date.parse(e.created_at));
  const times = [...asked, readyAt(reviews, issue) ?? NaN].filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

/** Whether `a` (`{issue, priority, ready}`) comes before `b` in the merge order: the higher priority (logic.mjs priorityOf, 0 the highest), then ready first, a PR not ready yet after every ready one, then the lower issue number. */
export function ahead(a, b) {
  if (a.priority !== b.priority) return a.priority < b.priority;
  const [x, y] = [a.ready ?? Infinity, b.ready ?? Infinity];
  return x !== y ? x < y : a.issue < b.issue;
}

const labelNames = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));

/** The labels of an Objective that has stopped moving: a person's stop or restart, a Block or a Question. */
export const STOP_LABELS = new Set([DRAFT_LABEL, RESTART_LABEL, ...Object.keys(STATE_LABELS).filter((l) => ["Blocked", "Question"].includes(STATE_LABELS[l]))]);

/**
 * Whether a sibling can move at all, from its open PR (GitHub's REST fields) and its issue as GitHub has them: the PR
 * open and not a draft (a Block or a Question makes it one), the issue open, carrying `objectiveLabel`, and none of a
 * draft's, a restart's, a Block's or a Question's labels (STOP_LABELS: the label stands even where the PR could not
 * be made a draft). Necessary for driving, never enough.
 */
export function moving({ pr, issue }, objectiveLabel = "pendulum:objective") {
  const labels = labelNames(issue);
  return pr?.state === "open" && pr.draft !== true && issue?.state === "open" && labels.includes(objectiveLabel) && !labels.some((l) => STOP_LABELS.has(l));
}

/** Whether `last` (the Objective's newest exit record) ended what Pendulum drove at or after `since` (ms): a stage that ended paused, waiting, blocked or the like. */
const endedSince = (last, since) => !!last && !GOING_EXITS.has(last.kind) && !(Date.parse(last.at) < since);

/**
 * Whether a queue-tending loop of this route tends Objective `issue` (backend.mjs `trigger.routes`): its ticks keep
 * that Objective's note and review label current. Only such a loop passes it as `tends` (the Actions dispatcher, a
 * serve, an Actions review stage, whose route's dispatcher always ticks); a one-shot local process (`run --wait`, a
 * local stage) gives none, so only a live lease holds it.
 */
export const tendedHere = (issue) => backend().trigger.routes(issue);
const tendsNone = () => false;

/**
 * The `tends` a review stage's end passes (review.mjs): tendedHere on the Actions route, whose dispatcher always ticks,
 * and for a local stage a serve launched (PENDULUM_SERVE_STAGE, a control variable only serve sets); none for a
 * one-shot local `run`, which only a live lease holds.
 */
export const stageTends = (env = process.env) => (backend(env).name !== "local" || env.PENDULUM_SERVE_STAGE === "1" ? tendedHere : undefined);

/**
 * Whether Pendulum drives sibling Objective `issue`'s open PR `pr` now, on positive, current evidence only. It must be
 * able to move (moving), and one of these must hold, from the issue's `comments` (null: unread) at `now` (GitHub's clock):
 * - a stage runs on it: the Objective's live lease (reconcile.mjs leaseOf), on any route;
 * - on an Objective the caller's loop tends (`tends`, tendedHere; none by default: its ticks end what stops being true), Pendulum's order
 *   note (overlapOf) of a DRIVE_KINDS kind names the PR's current head, or the head `updatedFrom` is GitHub's
 *   update-branch merge of (orderSteps reads that), and no stage ended otherwise than delivered since it was written
 *   (endedSince); such a note that its rebase waits (REBASE_WAITS) says the opposite: nothing works on it, or will
 *   before that wait ends, whatever its review label says;
 * - on an Objective this route tends, the review label is on the PR (a review owed or running), and the Objective's
 *   newest stage did not end otherwise.
 * Anything else is no evidence: unread, stale, a stage paused or waiting (on the default branch, an account, a usage
 * limit, a third-party reviewer), a merge waiting on a person, a note or label another route wrote and may have left
 * behind. Such a sibling holds nothing.
 */
export function driving({ pr, issue, comments, now = githubNow(), objectiveLabel = "pendulum:objective", tends = tendsNone, updatedFrom = null }) {
  if (!comments || !moving({ pr, issue }, objectiveLabel)) return false;
  const n = issue.number;
  if (leaseOf(comments, n, now)?.live) return true;
  if (!tends(issue)) return false;
  const exits = exitsOf(comments, n);
  if (exits.unread) return false;
  const last = exits.records.at(-1) ?? null;
  const note = driveNote(comments, n);
  if (note && (note.head === pr.head?.sha || note.head === updatedFrom) && !endedSince(last, note.since)) return !REBASE_WAITS.includes(note.kind);
  return labelNames(pr).includes(REVIEW_LABEL) && !endedSince(last, -Infinity);
}

/** Issue `n`'s order note among `comments` when it is one that says Pendulum drives its PR (DRIVE_KINDS) at a head it names, else null. */
const driveNote = (comments, n) => {
  const note = overlapOf(comments, n);
  return DRIVE_KINDS.includes(note?.kind) && !!note.head ? note : null;
};

/** The lease actions of a pass that merges the PR, or brings it up to date to merge (dispatch.mjs, act.mjs). */
const MERGE_LEASES = new Set(["merge", "update branch"]);
/** The order note's kinds that say the PR is finished: merging, or waiting for that in the order. */
const FINISHED_KINDS = Object.freeze(["merging", "mergewait", "turnwait"]);

/**
 * Since when (ms) order note `note` (overlapOf) says its PR was finished at `head`: its `finished` record's time, which
 * goes on as the note changes at that head (orderNote), else a finished note's own start; null when it says no such thing.
 */
const finishedSince = (note, head) => {
  if (!note || note.head !== head) return null;
  const r = lastRecord(note.body, "finished");
  if (r?.head === head && Number.isFinite(Date.parse(r.since))) return Date.parse(r.since);
  return FINISHED_KINDS.includes(note.kind) ? note.since : null;
};

/**
 * Whether Objective `issue`'s order note among `comments` says its PR was finished at `head`: reviewed and green, with
 * Pendulum merging it or holding its merge in the order, or since then its rebase at that same head (orderNote's
 * `finished` record). What a send-back's count reads (act.mjs, rebase_limit).
 */
export const finishedAt = (comments, issue, head) => finishedSince(driveNote(comments || [], issue), head) !== null;

/**
 * Whether sibling Objective `issue`'s open PR `pr` is finished and in Pendulum's hands to merge, on positive, current
 * evidence only (driving's arguments): it can move (moving), no review of it is owed (the review label), and a live lease
 * on it is a merge pass's (MERGE_LEASES: any other is a stage at work on it), or, with none, on an Objective the
 * caller's loop tends, its note says so (FINISHED_KINDS) at the PR's head or the head `updatedFrom` is GitHub's update
 * of, with no stage ended otherwise since. A note that its merge waits for `asker`, the
 * Objective behind it that asks, counts for nothing: written before a priority changed, it would have the two wait on each other.
 */
function finished({ pr, issue, comments, now, objectiveLabel, tends, updatedFrom = null, asker = null }) {
  if (!comments || !moving({ pr, issue }, objectiveLabel) || labelNames(pr).includes(REVIEW_LABEL)) return false;
  const lease = leaseOf(comments, issue.number, now);
  if (lease?.live) return MERGE_LEASES.has(lease.action);
  if (!tends(issue)) return false;
  const exits = exitsOf(comments, issue.number);
  const note = driveNote(comments, issue.number);
  return !exits.unread && FINISHED_KINDS.includes(note?.kind) && note.on !== asker && (note.head === pr.head?.sha || note.head === updatedFrom) && !endedSince(exits.records.at(-1) ?? null, note.since);
}

/**
 * Whether `head` is GitHub's update-branch merge of `from` (logic.mjs updateBranchHead: first parent `from`, second on
 * the default branch, made and signed by GitHub), as steps: `{read: "sibling-commit", sha}` and `{read:
 * "sibling-on-default", sha}`. A read that fails is no: the sibling then holds nothing.
 */
function* updateOfSteps(head, from) {
  try {
    const commit = yield { read: "sibling-commit", sha: head };
    const second = commit?.parents?.[1]?.sha;
    if (commit?.parents?.[0]?.sha !== from || !second) return false;
    return updateBranchHead(commit, from, yield { read: "sibling-on-default", sha: second });
  } catch {
    return false;
  }
}

/**
 * The head from which order note `old`'s finished time goes on to a note at `head`: `head` itself, or the note's own
 * where GitHub's update of the branch made `head` of it (updateOfSteps, #1661): the same finished PR. Any other push ends it.
 */
function* finishedFromSteps(old, head) {
  if (!old?.head || old.head === head || finishedSince(old, old.head) === null) return head;
  return (yield* updateOfSteps(head, old.head)) ? old.head : head;
}

/**
 * A merge, close, Block or maintainer hold ends either reason to wait for a P0. Its queue entry alone suffices
 * across routes, even before its review time or merge note is visible. Once it leaves, only canMerge can hold
 * the enqueue, until it goes back to work or its route ends the note (including a person's dequeue).
 */
function enqueueSibling({ pr, queued, how }, issue, objectiveLabel) {
  if (!moving({ pr, issue }, objectiveLabel) || [pr, issue].some((x) => labelNames(x).includes(HOLD_LABEL))) return false;
  if (queued) return true;
  // A pass waiting for the queue ahead is still merging. Without a decision, a conflict with
  // the base rules out the merging note, but "blocked" can just mean checks are running again.
  return how ? MERGING_ANSWERS.includes(how) : pr.mergeable_state !== "dirty";
}

/** The siblings in merge order. Only equal priorities need this PR's place. */
function* placesOf(others, me, { prNumber, kind, enqueue, objectiveLabel }) {
  const issues = yield { all: others.map((s) => ({ read: "sibling", n: s.issue, label: objectiveLabel })) };
  const known = [];
  for (const [i, { value: data }] of issues.entries()) {
    if (!data) continue;
    const priority = priorityOf(data);
    if (kind !== "rebase" && priority > me.priority) continue;
    const s = others[i];
    const protect = enqueue && priority === 0 && me.priority > priority;
    if (protect && !enqueueSibling(s, data, objectiveLabel)) continue;
    known.push({ ...s, data, priority, queued: protect && s.queued });
  }
  if (me.ready === undefined && known.some((s) => s.priority === me.priority)) me.ready = yield { read: "ready", issue: me.issue, pr: prNumber };
  const places = yield { all: known.map((s) => ({ read: "ready", issue: s.issue, pr: s.pr.number })) };
  return known.map((s, i) => ({ ...s, ready: places[i].value ?? null })).filter((s) => s.ready !== null || s.queued).sort((a, b) => (ahead(a, b) ? -1 : 1));
}

/**
 * The merge order's decision for Objective `issue`'s PR `prNumber` at `head`, as steps (steps.mjs): `{read: "open-prs"}`
 * (Pendulum's open PRs, each `{issue, pr, queued, how}`: objectiveOfPr, orderMemo), then with any other open and not a draft, `{read: "sibling",
 * n}` (issue n as GitHub has it, for its priority and its state; its own unless its `labels` are given) and `{read:
 * "ready", issue, pr}` (placeAt of that PR; its own unless `ready` is given), each kind for every sibling together. The siblings ahead of it (ahead) are
 * taken in that order: without `turns`, `{read: "trial", head, other}` first (siblingTrials' `{conflict, files}`, cached by
 * the pair of heads), and only for one that conflicts, `{read:
 * "sibling-comments", n, issue}` (its comments; with a drive note on an older head, updateOfSteps' reads of whether its
 * head is GitHub's update of that one). The first that conflicts with `head`, or under `turns` any, and that can merge
 * now (canMerge; for `kind` "rebase", that Pendulum drives: driving, on this route's Objectives `tends`) holds it: `{on,
 * pr, why, files}`, `why` "conflict" or "turn", with `priority` (`[its, this one's]`, priorityOf) when that put it ahead. Null: nothing holds it. With `kind` "rebase" and nothing ahead, a later
 * sibling that conflicts (`trial`) and is in the merge queue (`{read: "sibling-queued", pr}`) or can merge now holds it,
 * `why` "merging": it lands first, and the rebase takes it in. `note`
 * is this PR's own order note (overlapOf), which bounds that wait. A read that fails (a trial merge that cannot be computed, an issue or its comments unread) is no evidence: that sibling
 * holds nothing on that evidence. Only this PR's own reads ("open-prs", its
 * "ready", its issue) throw, for the caller to wait on. Only a queued P0 can hold an `enqueue` without a ready time.
 */
export function* orderSteps({ issue, prNumber, head, kind = "merge", ready = undefined, turns = false, enqueue = false, objectiveLabel = "pendulum:objective", now = githubNow(), tends = tendsNone, note = null, labels = undefined }) {
  const others = (yield { read: "open-prs", enqueue }).filter((s) => s.issue !== issue && s.pr?.state === "open" && s.pr.draft !== true && !!s.pr.head?.sha);
  if (!others.length) return null;
  const me = { issue, priority: priorityOf(labels ? { labels } : yield { read: "sibling", n: issue }), ready };
  const placed = yield* placesOf(others, me, { prNumber, kind, enqueue, objectiveLabel });
  // `says` (driving, finished) of sibling `s`: at its head, or at the one Pendulum's note names where GitHub's update of
  // the branch made its head since (act.mjs, a base wait's resume). `asker`: this Objective, for one ahead of it. A read that fails is no.
  function* evidence(s, says, asker = null) {
    try {
      const i = s.data ?? (yield { read: "sibling", n: s.issue });
      const comments = yield { read: "sibling-comments", n: s.issue, issue: i };
      const facts = { pr: s.pr, issue: i, comments, now, objectiveLabel, tends, asker };
      const note = driveNote(comments, s.issue);
      const yes = says(facts) || (!!note && note.head !== s.pr.head.sha && (yield* updateOfSteps(s.pr.head.sha, note.head)) && says({ ...facts, updatedFrom: note.head }));
      return yes ? { note } : null;
    } catch {
      return null;
    }
  }
  // A queue entry holds until the PR merges or leaves. Otherwise it must be finished and not itself
  // waiting for one ahead that can merge: that merge would send it back for a rebase.
  function* canMerge(s, asker = null) {
    if (s.queued) return true;
    const at = yield* evidence(s, finished, asker);
    if (at?.note?.kind !== "mergewait") return at;
    const on = placed.find((o) => o.issue === at.note.on && ahead(o, s));
    return on && (yield* canMerge(on)) ? null : at;
  }
  const first = placed.filter((s) => ahead(s, me));
  for (const s of first) {
    let hold = { on: s.issue, pr: s.pr.number, why: "turn", files: [], ...(s.priority < me.priority ? { priority: [s.priority, me.priority] } : {}) };
    if (!turns) {
      let t;
      try {
        t = yield { read: "trial", head, other: s.pr.head.sha };
      } catch {
        continue;
      }
      if (!t.conflict) continue;
      hold = { ...hold, why: "conflict", files: t.files || [] };
    }
    if (kind === "rebase" ? yield* evidence(s, driving) : yield* canMerge(s, issue)) return hold;
  }
  // This PR's own note at `head`: once its rebase is due (`rebasing`), or waits for a later PR (`queuewait`), no PR that
  // finished since holds it, so it never waits for one later PR after another.
  const mine = note?.head === head ? note : null;
  if (kind !== "rebase" || mine?.kind === "rebasing") return null;
  const waiting = mine?.kind === "queuewait" ? mine : null;
  for (const s of others.filter((o) => !first.some((r) => r.issue === o.issue)).map((o) => placed.find((r) => r.issue === o.issue) ?? o)) {
    try {
      const t = yield { read: "trial", head, other: s.pr.head.sha };
      if (!t.conflict) continue;
      if (waiting && s.issue !== waiting.on) {
        const at = (yield* evidence(s, finished))?.note;
        const since = at ? finishedSince(at, at.head) : null;
        if (since === null || since > waiting.since) continue;
      }
      const queued = yield { read: "sibling-queued", pr: s.pr.number };
      if (yield* canMerge({ ...s, queued })) return { on: s.issue, pr: s.pr.number, why: "merging", files: t.files || [] };
    } catch {
      continue;
    }
  }
  return null;
}

/** What a trial merge found (`hold.files`), after the sibling a wait names. */
const found = (hold) => (hold.files?.length ? `: a trial merge of the two heads conflicts in ${hold.files.length} file(s) (${list(hold.files, 5)})` : "");
const stops = (on) => `once ${quietRef(on)} merges, or Pendulum stops driving it: its own rebase waits, it Blocks, asks a Question, goes to Draft, restarts, closes, or waits on a person or the default branch`;
/** What ends a finished PR's wait: as `stops`, and the sibling going back to work. */
const yields = (on) => `once ${quietRef(on)} merges or can no longer merge now: its checks fail, it goes back for a review, a fix or a rebase, or it stops`;

const priorityName = (p) => PRIORITIES[p] ?? "no priority label";
/** What put the sibling a wait names ahead: its priority (`hold.priority`), else that it was ready first. */
const aheadBy = (hold) => (hold.priority ? `ahead by priority (${priorityName(hold.priority[0])} before ${priorityName(hold.priority[1])})` : "ready first");

/** The overlap note's text for a wait of kind `k` (WAIT_KINDS) on `hold` (orderSteps), for PR `prNumber`. */
export function orderWaitText(k, hold, prNumber) {
  const them = `${quietRef(hold.on)} (PR #${hold.pr})`;
  if (k === "turnwait") return `Pendulum: PR #${prNumber} is ready and waits its turn: the default branch requires up-to-date branches and has no merge queue, so Pendulum's PRs merge one at a time, by priority and then the one ready first. ${them} goes before it, ${aheadBy(hold)}; this PR merges ${yields(hold.on)}.`;
  if (k === "queuewait") return `Pendulum: PR #${prNumber} conflicts with the default branch, and its rebase waits for ${them}, which is merging${found(hold)}. It goes back for its rebase once that one merges or can no longer merge now.`;
  if (k === "rebasewait") return `Pendulum: PR #${prNumber} conflicts with the default branch, and its rebase waits for ${them}, ${aheadBy(hold)}${found(hold)}. Rebased now, it would need another rebase once that one merged; it goes back for its rebase ${stops(hold.on)}.`;
  return `Pendulum: PR #${prNumber} is ready, and its merge waits for ${them}, ${aheadBy(hold)}${found(hold)}. It merges ${yields(hold.on)}; a conflict that merge leaves sends it back for one rebase.`;
}

/** The merge order's wait in a log line or a merge pass's reason (`kind` "merge" or "rebase"). */
export const orderWaitReason = (hold, kind = "merge") => (hold.why === "turn" ? `it waits its turn behind ${quietRef(hold.on)} (PR #${hold.pr}), ${aheadBy(hold)}: the default branch requires up-to-date branches and has no merge queue` : `its ${kind === "rebase" ? "rebase" : "merge"} waits for ${quietRef(hold.on)} (PR #${hold.pr}), ${hold.why === "merging" ? "which is merging" : aheadBy(hold)}${found({ ...hold, files: hold.files?.slice(0, 3) })}`);

/** The text of a note that says Pendulum drives the PR, with nothing ahead of it (`merging`, `rebasing`). */
const driveText = (k, prNumber) =>
  k === "rebasing"
    ? `Pendulum: PR #${prNumber} goes back for a rebase; no PR it conflicts with is ahead of it or merging. Finished PRs may merge meanwhile; later rebases that conflict with it wait for it.`
    : `Pendulum: merging PR #${prNumber}; no PR ahead of it in the merge order holds it. Later PRs that conflict with it, or wait their turn, wait for it while it can merge.`;

/**
 * The issue's overlap note for what Pendulum decided of the PR at `head` (pure): with a wait (`hold`, orderSteps), the
 * note naming it, of kind `turnwait` or `queuewait` (a later PR that is merging), else `rebasewait` (`kind` "rebase": a send-back's) or `mergewait`; with none,
 * `rebasing` (a send-back) or `merging`. Its marker carries the sibling (or the Objective itself), the start, that
 * one's PR and `head`; the start is the `old` note's while it says the same of the same head and no stage ended since
 * (`last`, the newest exit record), else `now`. A `rebasing` note over a wait at the same head records what the PR
 * waited for (`waited`, orderWaitOn), and keeps that record while it stands; a note over a finished PR's at the same head records
 * since when it was finished (`finished`, finishedSince), and so does one at GitHub's update of that head (`from`, finishedFromSteps). `{kind, text, old}` to write, or null when the note says it already.
 */
export function orderNote({ issue, prNumber, head, hold, kind = "merge", old = null, last = null, now = githubNow(), from = head }) {
  const k = hold ? (hold.why === "turn" ? "turnwait" : hold.why === "merging" ? "queuewait" : kind === "rebase" ? "rebasewait" : "mergewait") : kind === "rebase" ? "rebasing" : "merging";
  const [on, pr] = hold ? [hold.on, hold.pr] : [issue, prNumber];
  const same = old?.kind === k && old.on === on && old.pr === pr && old.head === head && Number.isFinite(old.since) && !endedSince(last, old.since);
  // A rebase's wait for later PRs is one wait, whichever of them it names now (orderSteps' `waiting`).
  const goesOn = same || (k === "queuewait" && old?.kind === k && old.head === head && Number.isFinite(old.since));
  const start = Math.floor((goesOn ? old.since : now) / 1000) * 1000;
  const mark = `${k}-${on}-${start / 1000}-${pr}-${head}`;
  const finishedFrom = finishedSince(old, from);
  const finishedHere = finishedFrom !== null && !(FINISHED_KINDS.includes(k) && finishedFrom === start);
  const waited = k === "rebasing" && old?.head === head ? (WAIT_KINDS.includes(old.kind) && old.on ? { issue: old.on, pr: old.pr } : old.kind === k ? lastRecord(old.body, "waited") : null) : null;
  const text = `${hold ? orderWaitText(k, hold, prNumber) : driveText(k, prNumber)}${waited ? `\n${recordLine("waited", waited)}` : ""}${finishedHere ? `\n${recordLine("finished", { head, since: new Date(finishedFrom).toISOString() })}` : ""}`;
  return storedOf(old) === noteBody(issue, mark, text, old) ? null : { kind: mark, text, old };
}

/** The note that ends a DRIVE_KINDS note `old` on issue `issue` (pure): `{kind, text, old}`, or null when `old` says no such thing. */
export const endNote = (issue, old) => (DRIVE_KINDS.includes(old?.kind) ? { ...clearedOf(issue, old), old } : null);

/** The newest exit record among `comments` (reconcile.mjs exitsOf), or null. */
const lastExit = (comments, issue) => exitsOf(comments, issue).records?.at(-1) ?? null;

/** Write `note` (orderNote, endNote) as a step, a failure said in the log; it decides nothing. */
function* writeNote(issue, note, log) {
  if (!note) return;
  try {
    yield { write: "overlap", issue, ...note };
  } catch (e) {
    log(`#${issue}: its merge-order note could not be written (${String(e?.message || e).slice(0, 120)})`);
  }
}

/**
 * The merge order at one gate: `{read: "order-comments", issue}` (the issue's own comments, first: those Pendulum's App
 * wrote tell a process writing as a person the App's bot, whose reviews give the ready times, logic.mjs
 * isPendulumAppBot), orderSteps' steps, then its note on the issue (orderNote) at the PR's head `prHead` (`head` unless
 * given: the merge pass's reviewed head may be GitHub's update of it), `{write: "overlap", issue, kind, text, old}`
 * when it changes; with the comments unread the note is left as it is. `kind`: "merge" (a merge, an enqueue or a
 * branch update) or "rebase" (a send-back). Returns orderSteps' answer.
 */
export function* gateSteps({ kind = "merge", now = githubNow(), log = () => {}, prHead = undefined, ...args }) {
  let comments;
  try {
    comments = yield { read: "order-comments", issue: args.issue };
  } catch {
    comments = null;
  }
  const hold = yield* orderSteps({ ...args, kind, note: comments && overlapOf(comments, args.issue) });
  if (!comments) return hold;
  const old = overlapOf(comments, args.issue);
  const at = prHead ?? args.head;
  yield* writeNote(args.issue, orderNote({ issue: args.issue, prNumber: args.prNumber, head: at, hold, kind, old, last: lastExit(comments, args.issue), now, from: yield* finishedFromSteps(old, at) }), log);
  return hold;
}

/**
 * What the merge pass records once it answered `how` (session.mjs mergeSteps) for PR `prNumber` at `head` (pure, from
 * the issue's `comments`): for a MERGING_ANSWERS answer (`merging`), a note that Pendulum drives it (its gate's own, else `merging`);
 * for a wait on a person (PERSON_ANSWERS), the end of any note that said Pendulum drives it; for any other, nothing.
 * `{kind, text, old}` or null.
 */
export function orderSettleNote({ issue, prNumber, head, how, merging = MERGING_ANSWERS.includes(how), comments, now = githubNow(), from = head }) {
  const old = overlapOf(comments, issue);
  if (PERSON_ANSWERS.has(how)) return endNote(issue, old);
  if (!merging) return null;
  const last = lastExit(comments, issue);
  if (DRIVE_KINDS.includes(old?.kind) && old.head === head && !endedSince(last, old.since)) return null;
  return orderNote({ issue, prNumber, head, hold: null, old, last, now, from });
}

/** orderSettleNote as steps: `{read: "order-comments", issue}`, then its write; a failed read or write decides nothing. */
export function* orderSettleSteps({ issue, prNumber, head, how, merging = MERGING_ANSWERS.includes(how), now = githubNow(), log = () => {} }) {
  if (!PERSON_ANSWERS.has(how) && !merging) return;
  let comments;
  try {
    comments = yield { read: "order-comments", issue };
  } catch {
    return;
  }
  yield* writeNote(issue, orderSettleNote({ issue, prNumber, head, how, merging, comments, now, from: merging ? yield* finishedFromSteps(overlapOf(comments, issue), head) : head }), log);
}

// Each PR's place (placeAt), across calls of one process: GitHub keeps its events and reviews, so once known it never changes.
const readyCache = new Map();

/** Queue membership and the PR head GitHub reported with it, in the shape the merge order reads. */
function queuePr(p, listed = null) {
  const head = listed?.head ?? { ref: p.headRefName, repo: { full_name: p.headRepository?.nameWithOwner } };
  return { ...listed, number: p.number, state: p.state.toLowerCase(), draft: p.isDraft, labels: listed?.labels ?? p.labels?.nodes, head: { ...head, sha: p.headRefOid }, mergeable_state: p.mergeStateStatus?.toLowerCase(), queued: p.isInMergeQueue };
}

/**
 * The dispatcher's one PR listing and its reads of the queue. Include every eligible P0 in the first lower
 * priority PR's own queue read. A later pass in this tick sees what an earlier one actually did, including
 * an enqueue or a dequeue. Nothing carries into the next tick.
 */
export function orderMemo({ openPrOf, listed, comments, objectiveLabel, done, states }) {
  const byNumber = new Map(listed.map((i) => [i.number, i]));
  const issue = (n) => byNumber.get(n);
  const p0 = new Set(listed.filter((i) => priorityOf(i) === 0).map((i) => i.number));
  // A missing review record, another pass's lease, a failed read or pending checks tell us
  // nothing about queue membership. Keep GitHub's answer and let canMerge check the note.
  const decided = (result) => result && !["not-recorded", "lease", "pending"].includes(result.how);
  let asked = false;
  async function siblings(n) {
    if (asked || !p0.size || p0.has(n)) return null;
    asked = true;
    const numbers = [];
    for (const { issue: other, pr } of await openPrOf.all()) {
      if (!p0.has(other) || decided(done[other]?.[1]) || states.has(pr.number)) continue;
      if (enqueueSibling({ pr }, issue(other), objectiveLabel)) numbers.push(pr.number);
    }
    return { numbers, states };
  }
  const openPrs = async (enqueue) => (await openPrOf.all()).map((s) => {
    if (!enqueue || !p0.has(s.issue)) return s;
    const result = done[s.issue]?.[1];
    if (decided(result)) {
      const sha = result.report?.prHead ?? s.pr.head.sha;
      const pr = { ...s.pr, head: { ...s.pr.head, sha } };
      return { ...s, pr, queued: ["queued", "in-queue"].includes(result.how), how: result.how ?? result.action };
    }
    const now = states.get(s.pr.number);
    return now ? { ...s, pr: queuePr(now, s.pr), queued: now.isInMergeQueue } : s;
  });
  // With a queue, settle P0s first so a later enqueue sees today's readiness, including a drop,
  // even when both PRs first turn green this tick. Keep the order within each group.
  const passes = (issues) => issues.toSorted((a, b) => Number(p0.has(b.number)) - Number(p0.has(a.number)));
  return { openPrs, issue, comments, siblings, passes };
}

/**
 * The reads and writes of gateSteps and orderSettleSteps on GitHub, for repository `repo`: `trials()` gives the siblingTrials
 * the trial merges run in (opened by the caller, who closes it). `memo`, the caller's reads of this tick (the
 * dispatcher's), each optional: `openPrs()` the open PRs as gateSteps' "open-prs" answer, `issue(n)` an issue as listed
 * (one not in its listing is no open Objective, so none is read: null), `comments(n)` its comments as read; what this process wrote since is laid over them (withWrites).
 */
export function orderIO(repo, opts, { trials, memo = {}, log = () => {} }) {
  const commentsOf_ = async (n) => {
    const comments = withWrites(repo, n, (await memo.comments?.(n)) ?? (await listComments(repo, n, opts)));
    learnPendulumApp(comments);
    return comments;
  };
  // The open PRs' heads, fetched together before the first trial merge; and the open Objectives, from one listing.
  let heads = null;
  let listed = null;
  return async (s) => {
    if (s.write === "overlap") return say(repo, s.issue, s.old, s.kind, s.text, opts, log);
    switch (s.read) {
      case "open-prs": {
        const open = await (memo.openPrs ? memo.openPrs(s.enqueue) : openPrsOf(repo, opts, s.enqueue));
        heads = open.map((x) => x.pr?.head?.sha).filter(Boolean);
        for (const { pr, queued } of open) if (queued) noteWait({ kind: "pull", repo: repo.full, number: pr.number, facts: { queued } });
        return open;
      }
      case "ready": {
        const key = `${repo.full}#${s.pr}`;
        if (readyCache.has(key)) return readyCache.get(key);
        const [events, reviews] = await Promise.all([listTimeline(repo, s.pr, opts), listReviews(repo, s.pr, opts)]);
        const r = placeAt(events, reviews, s.issue);
        if (r !== null) remember(readyCache, key, r);
        return r;
      }
      case "sibling":
        if (memo.issue) return (await memo.issue(s.n)) ?? null;
        if (s.label) listed ??= listIssuesByLabel(repo, s.label, opts).then((all) => new Map(all.map((i) => [i.number, i])), () => new Map());
        return (await listed)?.get(s.n) ?? getIssue(repo, s.n, opts);
      case "trial": {
        const box = trials();
        const fetched = heads;
        heads = null;
        return waitOut(async () => {
          if (fetched) await box.heads?.(fetched).catch(() => {});
          return box.conflicts(s.head, s.other);
        });
      }
      case "sibling-queued":
        return inMergeQueue(repo, s.pr, opts);
      case "sibling-commit":
        return getCommit(repo, s.sha, opts);
      case "sibling-on-default":
        return onDefaultBranch(repo, s.sha, opts);
      case "sibling-comments":
      case "order-comments":
        return commentsOf_(s.n ?? s.issue);
      default:
        throw new Error(`no such merge-order step: ${JSON.stringify(s)}`);
    }
  };
}

/** Pendulum's open PRs on GitHub, each `{issue, pr}` (objectiveOfPr): gateSteps' "open-prs" answer. */
export async function openPrsOf(repo, opts, enqueue = false) {
  const prs = enqueue
    ? [...(await openPrStates(repo, opts, { order: true })).values()].filter((p) => p.labels.totalCount === p.labels.nodes.length).map((p) => queuePr(p))
    : await rest(`repos/${repo.full}/pulls?state=open&per_page=100`, { ...opts, paginate: true });
  return (prs || []).map((pr) => ({ issue: objectiveOfPr(pr, repo.full), pr, queued: pr.queued })).filter((x) => x.issue);
}

/**
 * gateSteps on GitHub for Objective `issue`'s PR (act.mjs: a branch update, a send-back): its trial merges in the
 * caller's siblingTrials (`trials`, a function giving it: the dispatcher's tick's), else in a scratch mirror of their
 * own, closed at the end; `memo` as orderIO's. With `write` false (a dry run) only orderSteps' reads, no note. Returns
 * orderSteps' answer; a read that fails throws.
 */
export async function orderGate(repo, { trials: shared = null, memo = {}, write = true, ...args }, opts, { log = () => {} } = {}) {
  let own = null;
  try {
    return await drive(write ? gateSteps({ ...args, log }) : orderSteps(args), orderIO(repo, opts, { trials: () => shared?.() ?? (own ??= siblingTrials(repo, opts)), memo, log }));
  } finally {
    own?.close();
  }
}

/**
 * End issue `issue`'s note that says Pendulum drives its PR (endNote), where Pendulum decides it no longer does with no
 * merge pass to say so (a review or a rebase waiting on two account labels), as steps: `{read: "order-comments",
 * issue}`, then the write. A failed read or write decides nothing.
 */
export function* endDriveSteps(issue, log = () => {}) {
  let comments;
  try {
    comments = yield { read: "order-comments", issue };
  } catch {
    return;
  }
  yield* writeNote(issue, endNote(issue, overlapOf(comments, issue)), log);
}

/** endDriveSteps on GitHub; `memo` as orderIO's. */
export const endDrive = (repo, issue, opts, { memo = {}, log = () => {} } = {}) => drive(endDriveSteps(issue, log), orderIO(repo, opts, { trials: () => null, memo, log }));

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
    else if (WAIT_KINDS.includes(old?.kind)) await say(repo, n, old, `cleared-${old.on}`, clearedNote(old.on), opts, log);
  }
}
