// The plan ledger (#852): what a split Objective has delivered and what is left, computed, never reported. The plan
// stage writes its checklist as items with stable ids, each naming the acceptance entries it serves
// ($PENDULUM_OUT/plan.json). Pendulum validates it at the work stage's exit and keeps it on the issue's plan comment, the
// one source of truth. Each work-stage delivery claims the item ids it delivers (exit.json `delivers`), recorded on its
// exit record; only the PR's merge books that claim. What is left is the plan's items less the booked and dropped ones,
// less the claim at hand: that one computation decides whether the Objective is finished, the next part, Closes versus
// Refs, max_parts, and the entries the reviewer defers. Pure: no read, no write.
import { entryKey } from "./logic.mjs";

/** The file the plan stage writes beside plan.md, and the one Pendulum hands a later stage from the ledger. */
export const PLAN_FILE = "plan.json";
/** An item's id: short and plain, so it reads the same in a claim, a table and a revision. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/**
 * The most characters of an item's text, and of a drop's reason, the ledger keeps: the whole ledger lives on the plan
 * comment beside the plan, within GitHub's 65,536-character limit on one comment.
 */
const TEXT_MAX = 300;
const line = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, TEXT_MAX);

/** Why an Objective with no ledger cannot go on, and its fix: a restart plans it again and writes one. */
export const NO_LEDGER = "its plan comment holds no plan ledger, so what is left of it cannot be computed";
export const NO_LEDGER_FIX = "Fix by restarting it: apply `pendulum:restart` (on a held Objective, then remove `pendulum:draft`); the restarted run plans it again and writes the ledger.";

/**
 * plan.json's text as the harness wrote it: `{items: [{id, text, acceptance: [entry ids]}], drop: [{id, reason}]}`,
 * checked for shape only (the entries and the ledger are revise's). `{error}` when it is not that shape.
 */
export function parsePlan(text) {
  let v;
  try {
    v = JSON.parse(String(text ?? ""));
  } catch {
    return { error: "plan.json is not JSON" };
  }
  if (!v || typeof v !== "object" || !Array.isArray(v.items) || !v.items.length) return { error: "plan.json has no `items` list" };
  const items = [];
  for (const i of v.items) {
    if (!i || typeof i !== "object" || typeof i.id !== "string" || !ID.test(i.id)) return { error: `plan.json has an item whose id is not 1 to 32 letters, digits, '.', '_' or '-' (${JSON.stringify(i?.id ?? null).slice(0, 40)})` };
    if (items.some((x) => x.id === i.id)) return { error: `plan.json lists item ${i.id} twice` };
    if (typeof i.text !== "string" || !line(i.text)) return { error: `item ${i.id} has no text` };
    const acceptance = Array.isArray(i.acceptance) ? [...new Set(i.acceptance.filter((a) => typeof a === "string" || Number.isInteger(a)).map(line).filter(Boolean))] : [];
    if (!acceptance.length) return { error: `item ${i.id} serves no acceptance entry` };
    items.push({ id: i.id, text: line(i.text), acceptance });
  }
  const drop = [];
  for (const d of Array.isArray(v.drop) ? v.drop : []) {
    if (!d || typeof d.id !== "string" || !d.id) return { error: "plan.json has a `drop` entry with no item id" };
    if (typeof d.reason !== "string" || !line(d.reason)) return { error: `plan.json drops item ${d.id} with no reason` };
    drop.push({ id: d.id, reason: line(d.reason) });
  }
  return { items, drop };
}

const same = (a, b) => a.text === b.text && a.acceptance.length === b.acceptance.length && a.acceptance.every((x, i) => x === b.acceptance[i]);

/**
 * The ledger after a parsed plan (parsePlan) revises `ledger` (null: there is none yet, so the plan is its first
 * revision), against the issue's acceptance `entries` (logic.mjs acceptanceEntries; [] when the issue has no Acceptance
 * section, so no entry can be checked). An item the ledger has comes back unchanged when a merge booked it, may change
 * while open, and leaves only by `drop` with a reason; a booked item is never dropped; a dropped id never comes back. A
 * new id is an added item. Every live item serves an entry the issue has, and every entry is served by a live item.
 * The revision (what was added, dropped and changed, `at`, by `pr`) is recorded when anything changed. Returns
 * `{ledger, changed}` or `{error}`.
 */
export function revise(ledger, plan, entries = [], { at = new Date().toISOString(), pr = null } = {}) {
  const was = ledger?.items ?? [];
  const byId = new Map(was.map((i) => [i.id, i]));
  const keys = new Map(entries.map((e) => [entryKey(e.id), e.id]));
  const dropping = new Map(plan.drop.map((d) => [d.id, d.reason]));
  const listed = new Map(plan.items.map((i) => [i.id, i]));
  const added = [];
  const changed = [];
  const dropped = [];
  const items = [];
  for (const old of was) {
    const now = listed.get(old.id);
    if (old.dropped) {
      if (now) return { error: `item ${old.id} was dropped; add the work under a new id` };
      items.push(old);
      continue;
    }
    if (dropping.has(old.id)) {
      if (old.pr) return { error: `item ${old.id} is booked by PR #${old.pr} and cannot be dropped` };
      if (now) return { error: `item ${old.id} is both listed and dropped` };
      items.push({ ...old, dropped: dropping.get(old.id) });
      dropped.push({ id: old.id, reason: dropping.get(old.id) });
      continue;
    }
    if (!now) return { error: `item ${old.id} is missing from plan.json: keep it, or drop it with a reason` };
    if (old.pr) {
      if (!same(old, now)) return { error: `item ${old.id} is booked by PR #${old.pr} and cannot change` };
      items.push(old);
      continue;
    }
    if (!same(old, now)) changed.push(old.id);
    items.push({ id: old.id, text: now.text, acceptance: now.acceptance });
  }
  for (const d of plan.drop) if (!byId.has(d.id)) return { error: `plan.json drops item ${d.id}, which the plan does not have` };
  for (const i of plan.items) {
    if (byId.has(i.id)) continue;
    items.push({ id: i.id, text: i.text, acceptance: i.acceptance });
    added.push(i.id);
  }
  // An open item names entries the issue has, each by its id there; a booked one keeps what it was booked with.
  if (keys.size) {
    for (const i of items) {
      if (i.pr || i.dropped) continue;
      const unknown = i.acceptance.find((a) => !keys.has(entryKey(a)));
      if (unknown !== undefined) return { error: `item ${i.id} names acceptance entry ${unknown}, which the issue does not have (its entries: ${[...keys.values()].join(", ")})` };
      i.acceptance = [...new Set(i.acceptance.map((a) => keys.get(entryKey(a))))];
    }
    const served = new Set(items.filter((i) => !i.dropped).flatMap((i) => i.acceptance.map(entryKey)));
    const unserved = entries.filter((e) => !served.has(entryKey(e.id))).map((e) => e.id);
    if (unserved.length) return { error: `acceptance entr${unserved.length === 1 ? "y" : "ies"} ${unserved.join(", ")} ${unserved.length === 1 ? "is" : "are"} served by no plan item` };
  }
  if (!items.some((i) => !i.dropped)) return { error: "the plan has no item left that is not dropped" };
  const revisions = [...(ledger?.revisions ?? [])];
  const any = added.length || changed.length || dropped.length;
  if (any) revisions.push({ at, ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}), ...(added.length ? { added } : {}), ...(changed.length ? { changed } : {}), ...(dropped.length ? { dropped } : {}) });
  return { ledger: { items, revisions }, changed: !!any };
}

/** The ledger's open items' ids: neither booked by a merge nor dropped. */
export const openItems = (ledger) => (ledger?.items ?? []).filter((i) => !i.pr && !i.dropped).map((i) => i.id);

/** What is left once `claim` (item ids) is booked too: the open items it does not name. The Objective is finished when none is. */
export const leftAfter = (ledger, claim = []) => openItems(ledger).filter((id) => !(claim || []).includes(id));

/** The claim PR `pr` carries: the newest of its exit records that names one (`delivers`), else none. */
export const claimOf = (exits, pr) => (exits || []).findLast((x) => x.pr === pr && Array.isArray(x.delivers))?.delivers ?? [];

/**
 * Why `claim` (exit.json's `delivers`) cannot stand against `ledger`, or "": an empty claim, an id the plan does not
 * have, one that was dropped, one a merged PR already delivered.
 */
export function claimFault(ledger, claim) {
  if (!Array.isArray(claim) || !claim.length) return "the exit record claims no plan item: `delivers` names none of the plan's item ids";
  const byId = new Map((ledger?.items ?? []).map((i) => [i.id, i]));
  for (const id of claim) {
    const i = byId.get(id);
    if (!i) return `the exit record claims item ${JSON.stringify(id).slice(0, 40)}, which the plan does not have`;
    if (i.dropped) return `the exit record claims item ${id}, which the plan dropped`;
    if (i.pr) return `the exit record claims item ${id}, which PR #${i.pr} already delivered`;
  }
  return "";
}

/** The ledger with `claim` booked to merged PR `pr`: each open item it names gets the PR; nothing else changes. */
export const book = (ledger, pr, claim = []) => ({ ...ledger, items: ledger.items.map((i) => (!i.pr && !i.dropped && claim.includes(i.id) ? { ...i, pr } : i)) });

/**
 * What a work stage's exit leaves of the plan, from what it holds: the plan comment's `ledger` (null for none), the
 * plan.json the harness wrote (`planText`, null for none), the issue's acceptance `entries`, the exit record's `claim`
 * (`delivers`), the `exit` kind, the merged parts so far (`parts`), whether this exit must claim (`claims`: a delivery,
 * a wait on the base or a Question that leaves a PR; never a send-back's rebase, whose PR's claim stands) and the
 * revision's `at` and `pr`. Returns `{ledger, write, delivers, fault, fix}`: the ledger to keep (`write` when it
 * changed), the claim to record (null for none), and why the exit Blocks ("" when it does not), with its `fix`. A
 * Blocked exit keeps its own reason: what of its plan and claim stands is kept, and nothing else Blocks it.
 */
export function planExit({ ledger = null, planText = null, entries = [], claim, exit, parts = 0, claims = true, at, pr = null }) {
  const blocked = exit === "blocked";
  if (!ledger && parts > 0) return { ledger: null, write: false, delivers: null, fault: blocked ? "" : NO_LEDGER, fix: NO_LEDGER_FIX };
  let next = ledger;
  let write = false;
  let fault = "";
  if (planText !== null && planText !== undefined) {
    const parsed = parsePlan(planText);
    const r = parsed.error ? parsed : revise(ledger, parsed, entries, { at, pr });
    if (r.error) fault = `the plan (plan.json) cannot stand: ${r.error}`;
    else ({ ledger: next, changed: write } = r);
  } else if (!ledger) fault = "the plan (plan.json) cannot stand: the stage wrote no $PENDULUM_OUT/plan.json";
  const given = Array.isArray(claim) ? [...new Set(claim.filter((c) => typeof c === "string"))] : null;
  const claimed = fault || !next ? "" : given?.length || claims ? claimFault(next, given) : "";
  const delivers = given?.length && !claimed ? given : null;
  if (blocked) return { ledger: fault ? ledger : next, write: !fault && write, delivers: fault ? null : delivers, fault: "", fix: null };
  if (fault || claimed) return { ledger, write: false, delivers: null, fault: fault || claimed, fix: null };
  return { ledger: next, write, delivers, fault: "", fix: null };
}

/**
 * The ledger's hidden line on the plan comment: `<` and `>` are JSON escapes, so no item text closes the comment, and
 * so are the line separators JSON leaves as they are, so the record stays one line.
 */
export const ledgerLine = (ledger) => `<!-- pendulum:ledger ${JSON.stringify({ items: ledger.items, revisions: ledger.revisions ?? [] }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")} -->`;
// GitHub's web editor saves a comment with CRLF line ends: the `\r` is no part of the record.
const LINE = /^<!-- pendulum:ledger (\{.*\}) -->\r?$/m;

/** The ledger a plan comment's body carries (ledgerLine), or null: none, or one that does not read as a ledger. */
export function ledgerIn(body) {
  const m = LINE.exec(String(body ?? ""));
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    const ok = (i) => i && typeof i.id === "string" && typeof i.text === "string" && Array.isArray(i.acceptance) && (i.pr === undefined || Number.isInteger(i.pr)) && (i.dropped === undefined || typeof i.dropped === "string");
    if (!Array.isArray(v?.items) || !v.items.every(ok)) return null;
    return { items: v.items, revisions: Array.isArray(v.revisions) ? v.revisions : [] };
  } catch {
    return null;
  }
}

/** Where the ledger starts in a plan comment's body (its hidden line), or -1: the plan text is what comes before it. */
export const ledgerAt = (body) => {
  const m = LINE.exec(String(body ?? ""));
  return m ? m.index : -1;
};

/**
 * $PENDULUM_IN/plan.json for a later stage, from the ledger: its live items (a booked one with the PR that delivered
 * it) and the dropped ones with their reasons. Written back as it stands, it changes nothing.
 */
export const planIn = (ledger) => `${JSON.stringify({ items: ledger.items.filter((i) => !i.dropped).map((i) => ({ id: i.id, text: i.text, acceptance: i.acceptance, ...(i.pr ? { pr: i.pr } : {}) })), dropped: ledger.items.filter((i) => i.dropped).map((i) => ({ id: i.id, text: i.text, reason: i.dropped })) }, null, 2)}\n`;

/**
 * What the reviewer is told of PR `pr`'s part (review.mjs splitPartBrief), from the ledger and the PR's `claim`: null for
 * an Objective one PR delivers whole (nothing booked before it, nothing left after it, no merged part) or with no
 * ledger. Else `{number, last, claimed, deferred, left}`: its 1-based part number (`parts`, the merged parts before it),
 * whether nothing is left after it, the claimed items, the acceptance entries only items left for a later part serve
 * (deferred, not "not met"), and those items' ids.
 */
export function partBrief(ledger, claim = [], { parts = 0 } = {}) {
  if (!ledger || ledger.unread) return null;
  const left = leftAfter(ledger, claim);
  if (!left.length && !parts && !ledger.items.some((i) => i.pr)) return null;
  const live = ledger.items.filter((i) => !i.dropped);
  const entries = [...new Map(live.flatMap((i) => i.acceptance).map((a) => [entryKey(a), a])).values()];
  const deferred = entries.filter((e) => live.filter((i) => i.acceptance.some((a) => entryKey(a) === entryKey(e))).every((i) => left.includes(i.id)));
  return { number: parts + 1, last: !left.length, claimed: live.filter((i) => claim.includes(i.id)), deferred, left };
}
