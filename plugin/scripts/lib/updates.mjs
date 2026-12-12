// A PR Pendulum keeps updating without merging (#1127). Each time Pendulum updates an Objective's PR (GitHub's
// update-branch, or a send-back that has its worker rebase it), it counts its own updates of that PR since Pendulum first
// reviewed it (overlap.mjs readyAt). From the second on, with no merge between, one comment on the issue says so: the PR,
// the count, and when each update came and what it waited on: what the update answered (the PR behind the default
// branch, conflicting with it, or waiting on its red) and the sibling the merge order held it for until then, when
// Pendulum's own overlap note named one (`after`). Each later update edits that comment, and the PR's merge
// ends it. The count is a fact of Pendulum's own records on the PR, never a timer or a threshold: its send-back notices
// (session.mjs rebaseNotice's `sendback` record, which `pendulum status` reads too) and its record of the branch updates it
// made (branchUpdatesBody). The comment holds nothing and decides nothing; `pendulum report` lists it under faults.
import { getPr, githubNow, listComments, listReviews, rest } from "./github.mjs";
import { lastRecord, marker, recordLine, selfLogin, trustedAuthor } from "./logic.mjs";
import { recordAuthor } from "./reconcile.mjs";
import { readyAt } from "./overlap.mjs";
import { drive } from "./steps.mjs";

/** Whose record counts by default: Pendulum's own on any route (reconcile.mjs recordAuthor), or before Pendulum knows its login, a writer's (as overlap.mjs overlapOf). */
const ownDefault = (c) => (selfLogin() ? recordAuthor(c) : trustedAuthor(c));

/** What each update waited on: the PR behind the default branch, conflicting with it, or waiting on its red (base-wait.mjs). */
export const UPDATE_ON = Object.freeze(["behind", "conflict", "base"]);

/** The largest body one of these comments is given; GitHub refuses a comment over 65,536 characters. */
const BODY_MAX = 60_000;

const isoOk = (x) => typeof x === "string" && Number.isFinite(Date.parse(x));
const byAt = (a, b) => Date.parse(a.at) - Date.parse(b.at);
const startsWith = (c, prefix) => String(c?.body || "").startsWith(prefix);
/** A record's `after` (the sibling the merge order held the PR for before the update: `{issue, pr}`), checked; null for none. */
const afterOf = (a) => (Number.isInteger(a?.issue) ? { issue: a.issue, pr: Number.isInteger(a.pr) ? a.pr : null } : null);

/**
 * The send-back notices of Pendulum's own (`own`) on Objective `issue`'s PR among the PR's `comments` (session.mjs
 * rebaseNotice), oldest first: `{at, n, limit, on, from, after}` from each one's `sendback` record, `at` the notice's posting.
 */
export function sendBacksOf(comments, issue, own = ownDefault) {
  const prefix = marker(issue, "rebase").replace(" -->", ":");
  return (comments || [])
    .filter((c) => own(c) && startsWith(c, prefix) && isoOk(c.created_at))
    .map((c) => ({ c, r: lastRecord(c.body, "sendback") }))
    .filter(({ r }) => Number.isInteger(r?.n) && Number.isInteger(r?.limit))
    .map(({ c, r }) => ({ at: c.created_at, n: r.n, limit: r.limit, on: UPDATE_ON.includes(r.on) ? r.on : null, from: typeof r.from === "string" ? r.from : null, after: afterOf(r.after) }))
    .sort(byAt);
}

/** The PR comment that records the branch updates Pendulum made (GitHub's update-branch), by Objective. */
const branchMark = (issue) => marker(issue, "branch-updates");

/** Pendulum's own record on the PR of its branch updates among the PR's `comments`: `{id, body, list}` (each `{at, on, from, after}`, oldest first), or null. */
export function branchUpdatesOf(comments, issue, own = ownDefault) {
  const c = (comments || []).find((x) => own(x) && startsWith(x, branchMark(issue)));
  if (!c) return null;
  const list = lastRecord(c.body, "branch-updates")?.list;
  return { id: c.id, body: c.body, list: (Array.isArray(list) ? list : []).filter((u) => isoOk(u?.at) && UPDATE_ON.includes(u.on)).map((u) => ({ at: u.at, on: u.on, from: typeof u.from === "string" ? u.from : null, after: afterOf(u.after) })).sort(byAt) };
}

/** The record's body for `list` (its newest that fit), on a PR whose base is `branch`. */
export function branchUpdatesBody(issue, list, branch = "main") {
  let kept = list;
  const text = (l) => `${branchMark(issue)}\nPendulum: GitHub's update-branch brought this branch up to date with \`${branch}\` ${list.length} time(s), the last at ${list.at(-1).at}. The issue says so once Pendulum has updated it twice with no merge between.\n${recordLine("branch-updates", { list: l })}`;
  while (kept.length > 1 && text(kept).length > BODY_MAX) kept = kept.slice(1);
  return text(kept);
}

/**
 * Pendulum's own updates of Objective `issue`'s PR since it became ready (`ready`, ms: its first review by Pendulum;
 * null, none yet, so none counts), from the PR's `comments`: each send-back notice (`how` "rebase") and each branch
 * update its record names (`how` "update"; `branchList`, that record's list when the caller has just written it), oldest
 * first, each `{at, how, on, after}`. The PR's merge ends them: it is never updated after.
 */
export function updatesOf({ comments, issue, ready, own = ownDefault, branchList = undefined }) {
  if (!Number.isFinite(ready)) return [];
  const rebases = sendBacksOf(comments, issue, own).map((s) => ({ at: s.at, how: "rebase", on: s.on, after: s.after }));
  const updates = (branchList ?? branchUpdatesOf(comments, issue, own)?.list ?? []).map((u) => ({ at: u.at, how: "update", on: u.on, after: afterOf(u.after) }));
  return [...rebases, ...updates].filter((u) => Date.parse(u.at) >= ready).sort(byAt);
}

/** The issue comment that says Objective `issue`'s PR `pr` keeps being updated. */
const lineMark = (issue, pr) => marker(issue, "updated", pr);

/** The record a line carries (updateLineBody), each field checked: `{pr, branch, ready, count, first, last, updates, merged}`; null when it has none. */
export function updateLineRecord(body) {
  const v = lastRecord(body, "updated");
  if (!Number.isInteger(v?.pr) || !Number.isInteger(v.count) || !isoOk(v.first) || !isoOk(v.last)) return null;
  const updates = (Array.isArray(v.updates) ? v.updates : []).filter((u) => isoOk(u?.at) && ["update", "rebase"].includes(u.how)).map((u) => ({ at: u.at, how: u.how, on: UPDATE_ON.includes(u.on) ? u.on : null, after: afterOf(u.after) }));
  return { pr: v.pr, branch: typeof v.branch === "string" ? v.branch : null, ready: isoOk(v.ready) ? v.ready : null, count: v.count, first: v.first, last: v.last, updates, merged: isoOk(v.merged) ? v.merged : null };
}

/** Pendulum's own line for PR `pr` (every PR's with `pr` null) among the issue's `comments`: `[{id, body, record}]`. */
export function updateLinesOf(comments, issue, pr = null, own = ownDefault) {
  const prefix = pr === null ? marker(issue, "updated").replace(" -->", ":") : lineMark(issue, pr);
  return (comments || []).filter((c) => own(c) && startsWith(c, prefix)).map((c) => ({ id: c.id, body: c.body, record: updateLineRecord(c.body) })).filter((l) => l.record);
}

const minute = (at) => `${new Date(at).toISOString().slice(0, 16)}Z`;
/** One update in words: when, what Pendulum did, and what the PR waited on that the update answered. */
const updateWords = (u, branch) => {
  const did = u.how === "update" ? "GitHub's update-branch" : "a rebase by its worker";
  const on = { behind: `\`${branch}\`, which it had fallen behind`, conflict: `a conflict with \`${branch}\``, base: `\`${branch}\`'s own red, which had cleared` }[u.on] ?? "not recorded";
  const after = u.after ? `, and before that for #${u.after.issue}${u.after.pr ? ` (PR #${u.after.pr})` : ""}, ahead of it in the merge order` : "";
  return `${minute(u.at)}: ${did}; it waited on ${on}${after}`;
};

/**
 * The issue line for PR `pr` (pure): `updates` (updatesOf: two or more, or the newest of `count`), `ready` (ms),
 * `branch` the PR's base, `merged` when the PR merged (ISO), else null. Lists the newest updates that fit, the count
 * whole; `first` is the first update's time.
 */
export function updateLineBody(issue, { pr, branch = "main", ready, updates, count = updates.length, first = updates[0]?.at, merged = null }) {
  const head = merged ? `Pendulum: PR #${pr} merged at ${minute(merged)}, after ${count} updates by Pendulum since its first review (${minute(ready)}).` : `Pendulum: PR #${pr} has been updated ${count} times by Pendulum since its first review (${minute(ready)}), with no merge between.`;
  const tail = merged ? "" : "\nThis holds nothing and changes nothing Pendulum does with the PR. `pendulum status` says what it waits on now; this comment is edited at each further update and when the PR merges.";
  const text = (kept) => {
    const cut = count - kept.length;
    const lines = kept.map((u, i) => `${cut + i + 1}. ${updateWords(u, branch)}`);
    const record = { pr, branch, ready: new Date(ready).toISOString(), count, first, last: updates.at(-1).at, updates: kept, merged };
    return `${lineMark(issue, pr)}\n${head} Each update and what it waited on${cut ? ` (the newest ${kept.length})` : ""}:\n${lines.join("\n")}${tail}\n${recordLine("updated", record)}`;
  };
  let kept = updates;
  while (kept.length > 1 && text(kept).length > BODY_MAX) kept = kept.slice(1);
  return text(kept);
}

/**
 * After Pendulum updated Objective `issue`'s PR `prNumber`, as steps: `{read: "pr-comments"}` (with `posted`, the
 * comment just posted on the PR: a send-back's notice, laid over the read); for a branch update (`branchUpdate`, `{at,
 * on, from}`), `{write: "branch-updates", id, body}` (its record on the PR, edited in place, made when absent); then
 * `{read: "ready"}` (the PR's first review by Pendulum, ms, or null). With two or more updates since then
 * (updatesOf): `{read: "issue-comments"}` and `{write: "line", id, body}` (the issue line, edited in place, made when
 * absent), unless it says that already. Returns `{count}`. `branch`: the PR's base.
 */
export function* updateSteps({ issue, prNumber, branch = "main", branchUpdate = null, posted = null, own = ownDefault }) {
  let comments = yield { read: "pr-comments" };
  if (posted) comments = [...(comments || []).filter((c) => c.id !== posted.id), posted];
  const old = branchUpdatesOf(comments, issue, own);
  let branchList = old?.list ?? [];
  if (branchUpdate) {
    branchList = [...branchList, branchUpdate];
    yield { write: "branch-updates", id: old?.id ?? null, body: branchUpdatesBody(issue, branchList, branch) };
  }
  const ready = yield { read: "ready" };
  const updates = updatesOf({ comments, issue, ready, own, branchList });
  if (updates.length < 2) return { count: updates.length };
  const line = updateLinesOf(yield { read: "issue-comments" }, issue, prNumber, own)[0] ?? null;
  const body = updateLineBody(issue, { pr: prNumber, branch, ready, updates });
  if (line?.body !== body) yield { write: "line", id: line?.id ?? null, body };
  return { count: updates.length };
}

/**
 * Once Objective `issue`'s PR merged, its line says so, as steps: `{read: "issue-comments"}` (unless `comments` are
 * given), and for each line of Pendulum's own that is not ended (PR `prNumber`'s, or with null every one), when that
 * PR merged (`mergedAt`, ISO, else `{read: "pr", number}`'s `merged_at`), `{write: "line", id, body}`. A PR not merged
 * leaves its line as it is. Returns the PRs whose lines it ended.
 */
export function* endUpdateSteps({ issue, prNumber = null, mergedAt = null, comments = null, own = ownDefault }) {
  const lines = updateLinesOf(comments ?? (yield { read: "issue-comments" }), issue, prNumber, own).filter((l) => !l.record.merged);
  const ended = [];
  for (const { id, record } of lines) {
    const at = mergedAt && record.pr === prNumber ? mergedAt : (yield { read: "pr", number: record.pr })?.merged_at;
    if (!isoOk(at)) continue;
    yield { write: "line", id, body: updateLineBody(issue, { pr: record.pr, branch: record.branch ?? "main", ready: Date.parse(record.ready ?? record.first), updates: record.updates, count: record.count, first: record.first, merged: at }) };
    ended.push(record.pr);
  }
  return ended;
}

/** The steps' reads and writes on GitHub, for Objective `issue`'s PR `prNumber`. */
const io = (repo, issue, prNumber, opts) => async (s) => {
  if (s.write) {
    const target = s.write === "line" ? issue : prNumber;
    return rest(s.id ? `repos/${repo.full}/issues/comments/${s.id}` : `repos/${repo.full}/issues/${target}/comments`, { ...opts, method: s.id ? "PATCH" : "POST", body: { body: s.body } });
  }
  switch (s.read) {
    case "pr-comments":
      return listComments(repo, prNumber, { ...opts, fresh: true });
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
 * updateSteps on GitHub, after Pendulum updated Objective `issue`'s PR `prNumber`: `branchUpdate` for GitHub's
 * update-branch (`{on, after}`; `from` the head it updated, `at` now), `posted` for a send-back's notice. A report only: a
 * failure is said in the log and decides nothing.
 */
export async function noteUpdate(repo, issue, { prNumber, branch = "main", branchUpdate = null, posted = null }, opts, { log = () => {}, now = () => new Date(githubNow()).toISOString() } = {}) {
  try {
    const r = await drive(updateSteps({ issue, prNumber, branch, branchUpdate: branchUpdate ? { at: now(), on: branchUpdate.on, from: branchUpdate.from ?? null, ...(branchUpdate.after ? { after: branchUpdate.after } : {}) } : null, posted }), io(repo, issue, prNumber, opts));
    if (r.count >= 2) log(`  #${issue}: PR #${prNumber} has been updated ${r.count} times since its first review with no merge between; said on the issue`);
  } catch (e) {
    log(`  #${issue}: PR #${prNumber}'s updates could not be recorded (${String(e?.message || e).slice(0, 120)})`);
  }
}

/** endUpdateSteps on GitHub; a failure is said in the log and decides nothing. */
export async function endUpdates(repo, issue, { prNumber = null, mergedAt = null, comments = null }, opts, { log = () => {} } = {}) {
  try {
    await drive(endUpdateSteps({ issue, prNumber, mergedAt, comments }), io(repo, issue, prNumber, opts));
  } catch (e) {
    log(`  #${issue}: the line on PR updates could not be ended (${String(e?.message || e).slice(0, 120)})`);
  }
}
