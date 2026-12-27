// A PR Pendulum keeps updating without merging (#1127). Every move of an Objective's PR's branch onto the default branch
// that Pendulum makes is recorded where it is made, in a comment Pendulum already keeps (logic.mjs movedIn): a stage's
// progress comment for what the stage pushed (outbox.mjs box.onMoved: a send-back's rebase or its conflict pass, Pendulum's
// rebase before a work or answer pass, its merge of the default branch as it pushes, a pass's own rebase), and the
// issue's merge-order note for GitHub's update-branch, which the dispatcher asks (overlap.mjs recordMove). One reader
// (movesOf) counts them since Pendulum first reviewed the PR (overlap.mjs readyAt). From the second on, with no merge
// between, one comment on the issue says so: the PR, the count, and when each move came and what it waited on: what the
// move answered (the PR behind the default branch, conflicting with it, or waiting on its red) and the sibling the merge
// order held it for until then, when Pendulum's own overlap note named one (`after`). Each later move edits that comment,
// and the PR's merge ends it. The count is a fact of Pendulum's own records, never a timer or a threshold. The comment
// holds nothing and decides nothing; `pendulum report` lists it under faults.
import { getPr, githubNow, listComments, listReviews, rest } from "./github.mjs";
import { MOVE_HOW, MOVE_ON, lastRecord, marker, moveKey, movedIn, quietRef, recordLine, selfLogin, trustedAuthor } from "./logic.mjs";
import { recordAuthor } from "./reconcile.mjs";
import { readyAt, recordMove } from "./overlap.mjs";
import { noticePost } from "./session.mjs";
import { drive } from "./steps.mjs";

/** Whose record counts by default: Pendulum's own on any route (reconcile.mjs recordAuthor), or before Pendulum knows its login, a writer's (as overlap.mjs overlapOf). */
const ownDefault = (c) => (selfLogin() ? recordAuthor(c) : trustedAuthor(c));

/** The largest body the issue line is given; GitHub refuses a comment over 65,536 characters. */
const BODY_MAX = 60_000;

const isoOk = (x) => typeof x === "string" && Number.isFinite(Date.parse(x));
const byAt = (a, b) => Date.parse(a.at) - Date.parse(b.at);
const startsWith = (c, prefix) => String(c?.body || "").startsWith(prefix);
/** A record's `after` (the sibling the merge order held the PR for before the move: `{issue, pr}`), checked; null for none. */
const afterOf = (a) => (Number.isInteger(a?.issue) ? { issue: a.issue, pr: Number.isInteger(a.pr) ? a.pr : null } : null);
const nowIso = () => new Date(githubNow()).toISOString();

/**
 * The send-back notices of Pendulum's own (`own`) on Objective `issue`'s PR among the PR's `comments` (session.mjs
 * rebaseNotice), oldest first: `{at, n, limit, on, from, after, overtaken}` from each one's `sendback` record, `at` the notice's posting.
 */
export function sendBacksOf(comments, issue, own = ownDefault) {
  const prefix = marker(issue, "rebase").replace(" -->", ":");
  return (comments || [])
    .filter((c) => own(c) && startsWith(c, prefix) && isoOk(c.created_at))
    .map((c) => ({ c, r: lastRecord(c.body, "sendback") }))
    .filter(({ r }) => Number.isInteger(r?.n) && Number.isInteger(r?.limit))
    .map(({ c, r }) => ({ at: c.created_at, n: r.n, limit: r.limit, on: MOVE_ON.includes(r.on) ? r.on : null, from: typeof r.from === "string" ? r.from : null, after: afterOf(r.after), overtaken: r.overtaken === true }))
    .sort(byAt);
}

/**
 * #1321: whether Objective `issue`'s PR is on a send-back now: one of Pendulum's own (`own`) send-back notices among its
 * `comments` names the PR's head `head` (session.mjs rebaseNotice's marker), the notice the dispatcher reads as not yet
 * answered (session.mjs rebaseSeen `already`). One naming an older head was answered by the push its stage made, so a
 * later resume of the Objective (after a Block or a Question) is no send-back.
 */
export const sentBackAt = (comments, issue, head, own = ownDefault) => !!head && (comments || []).some((c) => own(c) && String(c?.body || "").includes(marker(issue, "rebase", head)));

/**
 * Every move of Objective `issue`'s PRs' branches onto the default branch that Pendulum recorded (logic.mjs movedIn),
 * from the issue's `comments`: the `moved` records on its progress comments and its overlap note, Pendulum's own
 * (`own`) only, each move once, oldest first.
 */
export function movesOf(comments, issue, own = ownDefault) {
  const homes = [marker(issue, "progress").replace(" -->", ":"), marker(issue, "overlap").replace(" -->", ":")];
  const seen = new Map();
  for (const c of comments || []) {
    if (!own(c) || !homes.some((h) => startsWith(c, h))) continue;
    for (const m of movedIn(c.body)) if (!seen.has(moveKey(m))) seen.set(moveKey(m), m);
  }
  return [...seen.values()].sort(byAt);
}

/**
 * Pendulum's moves of Objective `issue`'s PR `pr` since it became ready (`ready`, ms: its first review by Pendulum;
 * null, none yet, so none counts), from the issue's `comments` (movesOf) and `also` (a move just made, whose record may
 * not read back yet), oldest first, each `{at, how, on, after}`. The PR's merge ends them: it is never moved after.
 */
export function updatesOf({ comments, issue, pr, ready, own = ownDefault, also = [] }) {
  if (!Number.isFinite(ready)) return [];
  const all = new Map(movesOf(comments, issue, own).map((m) => [moveKey(m), m]));
  for (const m of also) if (!all.has(moveKey(m))) all.set(moveKey(m), m);
  return [...all.values()].filter((m) => m.pr === pr && Date.parse(m.at) >= ready).sort(byAt).map((m) => ({ at: m.at, how: m.how, on: m.on, after: afterOf(m.after) }));
}

/** The issue comment that says Objective `issue`'s PR `pr` keeps being updated. */
const lineMark = (issue, pr) => marker(issue, "updated", pr);

/** The record a line carries (updateLineBody), each field checked: `{pr, branch, ready, count, first, last, updates, merged, closed}`; null when it has none. */
export function updateLineRecord(body) {
  const v = lastRecord(body, "updated");
  if (!Number.isInteger(v?.pr) || !Number.isInteger(v.count) || !isoOk(v.first) || !isoOk(v.last)) return null;
  const updates = (Array.isArray(v.updates) ? v.updates : []).filter((u) => isoOk(u?.at) && MOVE_HOW.includes(u.how)).map((u) => ({ at: u.at, how: u.how, on: MOVE_ON.includes(u.on) ? u.on : null, after: afterOf(u.after) }));
  return { pr: v.pr, branch: typeof v.branch === "string" ? v.branch : null, ready: isoOk(v.ready) ? v.ready : null, count: v.count, first: v.first, last: v.last, updates, merged: isoOk(v.merged) ? v.merged : null, closed: isoOk(v.closed) ? v.closed : null };
}

/** Pendulum's own line for PR `pr` (every PR's with `pr` null) among the issue's `comments`, oldest first: `[{id, body, record}]`. */
export function updateLinesOf(comments, issue, pr = null, own = ownDefault) {
  const prefix = pr === null ? marker(issue, "updated").replace(" -->", ":") : lineMark(issue, pr);
  return (comments || [])
    .filter((c) => own(c) && startsWith(c, prefix))
    .map((c) => ({ id: c.id, body: c.body, record: updateLineRecord(c.body) }))
    .filter((l) => l.record)
    .sort((a, b) => a.id - b.id);
}

const minute = (at) => `${new Date(at).toISOString().slice(0, 16)}Z`;
/** One move in words: when, what Pendulum did, and what the PR waited on that the move answered. */
const updateWords = (u, branch) => {
  const did = { update: "GitHub's update-branch", rebase: "Pendulum's rebase", merge: `Pendulum's merge of \`${branch}\``, resolved: `Pendulum's merge of \`${branch}\`, its conflicts resolved by a conflict pass`, pass: "a rebase or merge by its agent, which Pendulum pushed" }[u.how];
  const on = { behind: `\`${branch}\`, which it had fallen behind`, conflict: `a conflict with \`${branch}\``, base: `\`${branch}\`'s own red, which had cleared`, blocker: "the issue that blocked it, on whose pull request it was built" }[u.on] ?? "not recorded";
  const after = u.after ? `, and before that for ${quietRef(u.after.issue)}${u.after.pr ? ` (PR #${u.after.pr})` : ""}, ahead of it in the merge order` : "";
  return `${minute(u.at)}: ${did}; it waited on ${on}${after}`;
};

/**
 * The issue line for PR `pr` (pure): `updates` (updatesOf: two or more, or the newest of `count`), `ready` (ms),
 * `branch` the PR's base, `merged` when the PR merged (ISO), `closed` when it was closed unmerged, else null. Lists the
 * newest updates that fit, the count whole; `first` is the first update's time. `at`: the mention (`@login `) the line
 * carries when it is first posted.
 */
export function updateLineBody(issue, { pr, branch = "main", ready, updates, count = updates.length, first = updates[0]?.at, merged = null, closed = null, at = "" }) {
  const since = `after ${count} updates by Pendulum since its first review (${minute(ready)})`;
  const head = merged ? `Pendulum: PR #${pr} merged at ${minute(merged)}, ${since}.` : closed ? `Pendulum: PR #${pr} was closed unmerged at ${minute(closed)}, ${since}.` : `${at}Pendulum: PR #${pr} has been updated ${count} times by Pendulum since its first review (${minute(ready)}), with no merge between.`;
  const tail = merged || closed ? "" : "\n\nThis holds nothing and changes nothing Pendulum does with the PR. `pendulum status` says what it waits on now; this comment is edited at each further update and when the PR merges or is closed.";
  const text = (kept) => {
    const cut = count - kept.length;
    const lines = kept.map((u, i) => `${cut + i + 1}. ${updateWords(u, branch)}`);
    const record = { pr, branch, ready: new Date(ready).toISOString(), count, first, last: updates.at(-1).at, updates: kept, merged, closed };
    return `${lineMark(issue, pr)}\n${head} Each update and what it waited on${cut ? ` (the newest ${kept.length})` : ""}:\n${lines.join("\n")}${tail}\n${recordLine("updated", record)}`;
  };
  let kept = updates;
  while (kept.length > 1 && text(kept).length > BODY_MAX) kept = kept.slice(1);
  return text(kept);
}

/**
 * After Pendulum moved Objective `issue`'s PR `prNumber`'s branch onto the default branch, as steps: `{read: "ready"}`
 * (the PR's first review by Pendulum, ms, or null), then `{read: "issue-comments"}`; with two or more moves since then
 * (updatesOf, with `move`, the one just made, laid over the read), `{write: "line", id, body}`: the issue line, edited in
 * place, or made when absent, then with `notify`'s mention, once, as a Block's notice has it; nothing when it says that
 * already. A line just made is read back (`{read: "issue-comments"}`): when another process made one for the PR first
 * (a race between two moves), the newer one goes (`{delete: id}`), and the next move edits the one that stays. Then
 * each other PR's line still open is ended once its PR is closed (endUpdateSteps). Returns `{count}`. `branch`: the PR's
 * base.
 */
export function* updateSteps({ issue, prNumber, branch = "main", move = null, own = ownDefault, notify = "" }) {
  const ready = yield { read: "ready" };
  if (!Number.isFinite(ready)) return { count: 0 };
  const comments = yield { read: "issue-comments" };
  const updates = updatesOf({ comments, issue, pr: prNumber, ready, own, also: move ? [move] : [] });
  if (updates.length >= 2) {
    const line = updateLinesOf(comments, issue, prNumber, own)[0] ?? null;
    const body = updateLineBody(issue, { pr: prNumber, branch, ready, updates, at: !line && notify ? `@${notify} ` : "" });
    if (line?.body !== body) {
      const made = yield { write: "line", id: line?.id ?? null, body };
      if (!line && made?.id) {
        const first = updateLinesOf(yield { read: "issue-comments" }, issue, prNumber, own)[0];
        if (first && first.id !== made.id) yield { delete: made.id };
      }
    }
  }
  yield* endUpdateSteps({ issue, comments, own, skip: prNumber });
  return { count: updates.length };
}

/**
 * Once a PR of Objective `issue` merged or was closed unmerged, its line says so, as steps: `{read: "issue-comments"}`
 * (unless `comments` are given), and for each line of Pendulum's own still open (PR `prNumber`'s, or with null every
 * one but `skip`'s), when that PR merged (`mergedAt`, ISO, else `{read: "pr", number}`'s `merged_at`) or was closed
 * (its `closed_at`), `{write: "line", id, body}`. A PR still open leaves its line as it is. Returns the PRs whose lines
 * it ended.
 */
export function* endUpdateSteps({ issue, prNumber = null, mergedAt = null, comments = null, own = ownDefault, skip = null }) {
  const lines = updateLinesOf(comments ?? (yield { read: "issue-comments" }), issue, prNumber, own).filter((l) => !l.record.merged && !l.record.closed && l.record.pr !== skip);
  const ended = [];
  for (const { id, record } of lines) {
    const pr = mergedAt && record.pr === prNumber ? { merged_at: mergedAt } : yield { read: "pr", number: record.pr };
    const merged = isoOk(pr?.merged_at) ? pr.merged_at : null;
    const closed = !merged && pr?.state === "closed" && isoOk(pr.closed_at) ? pr.closed_at : null;
    if (!merged && !closed) continue;
    yield { write: "line", id, body: updateLineBody(issue, { pr: record.pr, branch: record.branch ?? "main", ready: Date.parse(record.ready ?? record.first), updates: record.updates, count: record.count, first: record.first, merged, closed }) };
    ended.push(record.pr);
  }
  return ended;
}

/**
 * The steps' reads and writes on GitHub, for Objective `issue`'s PR `prNumber`. A new line is posted as a Block's notice
 * is (session.mjs noticePost: with local mode's notice token, as Pendulum's App, so its mention notifies).
 */
const io = (repo, issue, prNumber, opts) => async (s) => {
  if ("delete" in s) return rest(`repos/${repo.full}/issues/comments/${s.delete}`, { ...opts, method: "DELETE" });
  if (s.write === "line") {
    if (s.id) return rest(`repos/${repo.full}/issues/comments/${s.id}`, { ...opts, method: "PATCH", body: { body: s.body } });
    return noticePost({ notice: opts.notice ?? null, token: opts.token, what: "the line on PR updates", post: (o) => rest(`repos/${repo.full}/issues/${issue}/comments`, { ...opts, ...o, method: "POST", body: { body: s.body } }) });
  }
  switch (s.read) {
    case "ready":
      return readyAt(await listReviews(repo, prNumber, opts), issue);
    case "issue-comments":
      return listComments(repo, issue, { ...opts, fresh: true });
    case "pr":
      return getPr(repo, s.number, opts);
    default:
      throw new Error(`no such update step: ${JSON.stringify(s)}`);
  }
};

/**
 * updateSteps on GitHub, after Pendulum moved Objective `issue`'s PR `prNumber`'s branch onto the default branch
 * (`move`, the one just made, recorded already). A report only: a failure is said in the log and decides nothing.
 */
export async function noteUpdate(repo, issue, { prNumber, branch = "main", move = null }, opts, { log = () => {}, notify = "" } = {}) {
  try {
    const r = await drive(updateSteps({ issue, prNumber, branch, move, notify }), io(repo, issue, prNumber, opts));
    if (r.count >= 2) log(`  #${issue}: PR #${prNumber} has been updated ${r.count} times since its first review with no merge between; said on the issue`);
  } catch (e) {
    log(`  #${issue}: PR #${prNumber}'s updates could not be counted (${String(e?.message || e).slice(0, 120)})`);
  }
}

/**
 * GitHub's update-branch of Objective `issue`'s PR `prNumber`, which the dispatcher asked (act.mjs, base-wait.mjs): its
 * move recorded on the issue's merge-order note (overlap.mjs recordMove; `on` what it answered, `from` the head it
 * updated, `after` the sibling the order held it for), then counted (noteUpdate). A move with no note to carry it
 * (without `auto_merge`) is said in the log and not counted. Never throws.
 */
export async function branchUpdated(repo, issue, { prNumber, branch = "main", on, from = null, after = null }, opts, { log = () => {}, notify = "", now = nowIso } = {}) {
  // Every field as movedIn reads it back (`after` null for none), so the order note's next rewrite finds it unchanged.
  const move = { at: now(), pr: prNumber, how: "update", on, from, to: null, after: after ?? null };
  const recorded = await recordMove(repo, issue, move, opts).catch((e) => (log(`  #${issue}: PR #${prNumber}'s update was not recorded (${String(e?.message || e).slice(0, 120)})`), null));
  if (recorded === false) log(`  #${issue}: PR #${prNumber}'s update was not recorded: the issue has no merge-order note of Pendulum's to carry it`);
  if (recorded) await noteUpdate(repo, issue, { prNumber, branch, move }, opts, { log, notify });
}

/**
 * The stage's record of each move of its PR's branch onto the default branch it pushes (outbox.mjs box.onMoved, given
 * `{from, to, how}`): the move on the stage's progress comment (`progress.moved`), written before it is counted
 * (noteUpdate). `prOf()`: the stage's PR's number, or null before it has one (nothing is recorded); `waited()`: what the
 * move answered and what the order held it for, `{on, after}` (a send-back's rebase: its notice's record), else it
 * answered the default branch the PR had fallen behind. `opts.token`, `opts.notice`: the stage's.
 */
export const moveRecorder = ({ repo, issue, branch = "main", progress, prOf, waited = () => null, notify = "", log = () => {}, now = nowIso }, opts) => async ({ from, to, how }) => {
  const pr = prOf();
  if (!Number.isInteger(pr)) return;
  const w = waited() ?? {};
  const move = { at: now(), pr, how, on: MOVE_ON.includes(w.on) ? w.on : "behind", from, to, after: w.after ?? null };
  progress.moved(move);
  await progress.settled?.();
  await noteUpdate(repo, issue, { prNumber: pr, branch, move }, opts, { log, notify });
};

/** endUpdateSteps on GitHub (`prNumber` null: every PR's line); a failure is said in the log and decides nothing. */
export async function endUpdates(repo, issue, { prNumber = null, mergedAt = null, comments = null }, opts, { log = () => {} } = {}) {
  try {
    await drive(endUpdateSteps({ issue, prNumber, mergedAt, comments }), io(repo, issue, prNumber, opts));
  } catch (e) {
    log(`  #${issue}: the line on PR updates could not be ended (${String(e?.message || e).slice(0, 120)})`);
  }
}
