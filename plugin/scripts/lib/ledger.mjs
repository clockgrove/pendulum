// The plan ledger (#852): what a split Objective has delivered and what is left, computed, never reported. The plan
// stage writes its checklist as items with stable ids, each naming the acceptance entries it serves
// ($PENDULUM_OUT/plan.json). Pendulum validates it at the work stage's exit and keeps it on the issue's plan comment, the
// one source of truth. Each work-stage delivery claims the item ids it delivers (exit.json `delivers`), recorded on its
// exit record; only the PR's merge books that claim. What is left is the plan's items less the booked and dropped ones,
// less the claim at hand: that one computation decides whether the Objective is finished, the next part, Closes versus
// Refs, max_parts, and the entries the reviewer defers. Pure: no read, no write.
import { entryKey, fenceFile, idList, isHostName, marker, markerRecord, recordLine, restartedAt, pendulumAppId, selfLogin, throughApp, trustedAuthor } from "./logic.mjs";
import { PROOF_BY, TESTED_BY, TEST_BEHAVIOUR, UNRUN_NEEDS, misnamed, misnamedText } from "./proofs.mjs";

/** The most characters of a path an item's `files` names: past it, no path of a repository's. */
const PATH_MAX = 300;
/**
 * Whether `p` is a path a plan item's `files` may name: a string naming one file from the repository's root, as git
 * and GitHub's file listings write it. Not absolute, no empty, `.` or `..` segment (so no trailing `/`, a directory,
 * and no `scheme://` URL), no backslash, no glob wildcard (`*`, `?`) and no white space around it. `[`, `]` and `:`
 * are literal, as in a route file's name (`app/[slug]/page.tsx`): the overlap and the fence compare paths exactly.
 */
export const planPath = (p) => typeof p === "string" && p.length <= PATH_MAX && p.trim() === p && !p.split("/").some((s) => !s || s === "." || s === "..") && ![..."\\*?"].some((c) => p.includes(c));

/** The file the plan stage writes beside plan.md, and the one Pendulum hands a later stage from the ledger. */
export const PLAN_FILE = "plan.json";
/** An item's id: short and plain, so it reads the same in a claim, a table and a revision. */
export const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
/**
 * The most characters of an item's text, and of a drop's reason, the ledger keeps: the whole ledger lives on the plan
 * comment beside the plan, within GitHub's 65,536-character limit on one comment.
 */
const TEXT_MAX = 300;
/**
 * The most live items a plan may hold, and the most revisions the ledger keeps (the newest): the ledger, its table and
 * the plan text share one comment within GitHub's 65,536-character limit, and 60 items at TEXT_MAX with their entries
 * fill about a third of it. A plan past that is an Objective to split.
 */
export const ITEMS_MAX = 60;
/** One Objective's allowance for the start note (overlap.mjs filesKnown) and the whole plan comment. */
export const FILES_MAX = 200;
/**
 * GitHub allows 65,536 characters per comment. Reserve 1024 bytes for the marker and 1024 for the ledger heading
 * and note (handoff.mjs withLedger). planRecords shortens the lists further when their escaped paths need more.
 */
const RECORDS_ROOM = 65_536 - 2048;
export const REVISIONS_MAX = 20;
const line = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, TEXT_MAX);
/**
 * A proof's optional `test` (proofs.mjs TESTED_BY, #1556) as `{test: {command, files, behaviour}}`, for the proof to
 * carry; {} for none, or one that is not that shape (a command that is not one line the ledger holds whole, no `files`
 * or one that is no planPath, another `behaviour`). It only adds to a proof, so it never makes the plan a fault: the
 * entry then names no test, which the review says (base-proofs.mjs).
 */
function testOf({ by, test }) {
  const command = typeof test?.command === "string" ? test.command.trim() : "";
  const files = Array.isArray(test?.files) && test.files.every(planPath) ? [...new Set(test.files)] : [];
  if (!TESTED_BY.includes(by) || !command || command.length > TEXT_MAX || command.split(/\r?\n/).length > 1 || !files.length || !TEST_BEHAVIOUR.includes(test.behaviour)) return {};
  return { test: { command, files, behaviour: test.behaviour } };
}
/**
 * One proof of plan.json's `proofs` (proofs.mjs PROOF_BY), checked for shape: `{entry, by}` and the field its `by`
 * needs (`command` for `command`, `stage` and `unrun`, `check`, `decision`, `paths`; `unrun`'s `needs`, one of
 * UNRUN_NEEDS, and with `missing` its optional `addedBy`, an issue or PR number; `stage`'s `hosts`, host names, #1189,
 * kept whole so `[]` stands as none; one with no `hosts` parses, and proofs.mjs misnamedWhy puts it back to the agent,
 * #1203, so the plan's other proofs are still read), and the `test` testOf reads, else `{error}`.
 */
function proofOf(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return { error: "plan.json has a proof that is not an object" };
  const entry = typeof p.entry === "string" || Number.isInteger(p.entry) ? line(p.entry) : "";
  if (!entry) return { error: "plan.json has a proof that names no `entry`" };
  if (!PROOF_BY.includes(p.by)) return { error: `the proof of entry ${entry} has no \`by\` of ${PROOF_BY.join(", ")}` };
  const need = { command: "command", stage: "command", unrun: "command", check: "check", decision: "decision" }[p.by];
  if (need && (typeof p[need] !== "string" || !line(p[need]))) return { error: `the proof of entry ${entry} is by ${p.by} and names no \`${need}\`` };
  if (p.by === "handover") {
    const paths = Array.isArray(p.paths) && p.paths.every((x) => typeof x === "string" && line(x)) ? p.paths.map(line) : [];
    if (!paths.length) return { error: `the proof of entry ${entry} is by handover and names no \`paths\`` };
    return { entry, by: p.by, paths };
  }
  if (p.by === "stage" && p.hosts !== undefined && p.hosts !== null) {
    const hosts = Array.isArray(p.hosts) && p.hosts.every((h) => typeof h === "string") ? [...new Set(p.hosts.map((h) => h.trim().toLowerCase()))] : null;
    if (!hosts?.every(isHostName)) return { error: `the proof of entry ${entry} has \`hosts\` that are not host names (no scheme, port or path)` };
    return { entry, by: p.by, command: line(p.command), hosts, ...testOf(p) };
  }
  if (p.by === "unrun") {
    if (!UNRUN_NEEDS.includes(p.needs)) return { error: `the proof of entry ${entry} is by unrun and names no \`needs\` of ${UNRUN_NEEDS.join(", ")}` };
    const addedBy = p.needs === "missing" && p.addedBy !== undefined && p.addedBy !== null ? p.addedBy : null;
    if (addedBy !== null && !(Number.isInteger(addedBy) && addedBy > 0)) return { error: `the proof of entry ${entry} has an \`addedBy\` that is no issue or PR number` };
    return { entry, by: p.by, command: line(p.command), needs: p.needs, ...(addedBy ? { addedBy } : {}) };
  }
  return { entry, by: p.by, ...(need ? { [need]: line(p[need]) } : {}), ...testOf(p) };
}

/** Why an Objective with no ledger cannot go on, and its fix: a restart plans it again and writes one. */
export const NO_LEDGER = "its plan comment holds no plan ledger, so what is left of it cannot be computed";
export const NO_LEDGER_FIX = "Fix by restarting it: run `pendulum restart <issue> --check`, which names what the restart discards and writes nothing, then, on a yes, the same command without `--check` (on a held Objective, then remove `pendulum:draft`); the restarted run plans it again and writes the ledger.";

/**
 * plan.json's text as the harness wrote it: `{items: [{id, text, acceptance: [entry ids], files: [paths], filesOmitted?, part?, done?: PR}],
 * drop: [{id, reason}], proofs: [{entry, by, ...}]}`, checked for shape only (the entries and the ledger are revise's).
 * `files`: the files the item changes (planPath each; [] for none), which the overlap and the fix-pass fence read
 * (planJsonFiles); revise requires it of every open item. `part`: the PR, 1, 2 and on, that delivers the item (revise
 * numbers the open parts; claimFault holds a PR to the lowest; null or none: the lowest open part). `done`: the
 * merged PR of this Objective that already delivered the item (a restarted run's plan; revise verifies it). `proofs`:
 * where each acceptance entry is proved (proofOf; proofs.mjs decides what this repository can prove). `{error}` when it
 * is not that shape.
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
    if (!i || typeof i !== "object" || typeof i.id !== "string" || !ITEM_ID.test(i.id)) return { error: `plan.json has an item whose id is not 1 to 32 letters, digits, '.', '_' or '-' (${JSON.stringify(i?.id ?? null).slice(0, 40)})` };
    if (items.some((x) => x.id === i.id)) return { error: `plan.json lists item ${i.id} twice` };
    if (typeof i.text !== "string" || !line(i.text)) return { error: `item ${i.id} has no text` };
    const acceptance = Array.isArray(i.acceptance) ? [...new Set(i.acceptance.filter((a) => typeof a === "string" || Number.isInteger(a)).map(line).filter(Boolean))] : [];
    if (i.done !== undefined && i.done !== null && !(Number.isInteger(i.done) && i.done > 0)) return { error: `item ${i.id} has a \`done\` that is no PR number` };
    if (i.files !== undefined && !Array.isArray(i.files)) return { error: `item ${i.id} has a \`files\` that is not a list` };
    if (i.part !== undefined && i.part !== null && !(Number.isSafeInteger(i.part) && i.part > 0)) return { error: `item ${i.id} has a \`part\` that is no whole number from 1` };
    const odd = (i.files ?? []).find((f) => !planPath(f));
    if (odd !== undefined) return { error: `item ${i.id} names ${JSON.stringify(odd).slice(0, 60)} in \`files\`, which is no file path from the repository's root (no ./, .., leading /, trailing /, backslash, * or ?)` };
    const files = i.files ? { files: [...new Set(i.files)] } : {};
    if (i.files && Number.isSafeInteger(i.filesOmitted) && i.filesOmitted > 0) files.filesOmitted = i.filesOmitted;
    items.push({ id: i.id, text: line(i.text), acceptance, ...files, ...(i.part ? { part: i.part } : {}), ...(i.done ? { done: i.done } : {}) });
  }
  const drop = [];
  for (const d of Array.isArray(v.drop) ? v.drop : []) {
    if (!d || typeof d.id !== "string" || !d.id) return { error: "plan.json has a `drop` entry with no item id" };
    if (typeof d.reason !== "string" || !line(d.reason)) return { error: `plan.json drops item ${d.id} with no reason` };
    drop.push({ id: d.id, reason: line(d.reason) });
  }
  if (v.proofs !== undefined && !Array.isArray(v.proofs)) return { error: "plan.json's `proofs` is not a list" };
  const proofs = [];
  for (const p of v.proofs || []) {
    const r = proofOf(p);
    if (r.error) return r;
    proofs.push(r);
  }
  return { items, drop, proofs };
}

/**
 * The items and proofs a plan.json text states (parsePlan), as the plan-time check (proofs.mjs unprovable) reads them
 * while it is written: none of either when it does not read.
 */
export const planProofsIn = (text) => {
  const plan = parsePlan(text);
  return { items: plan.items ?? [], proofs: plan.proofs ?? [] };
};

/**
 * The files a plan.json text's open items name, once each, in plan order and in the order to keep them.
 * A booked id stays delivered even if the stage took its `done` off. Null when the plan does not parse.
 */
export const planJsonListing = (text, ledger = null) => {
  const plan = parsePlan(text);
  if (plan.error) return null;
  const booked = new Set((ledger?.items ?? []).filter((i) => i.pr || i.dropped).map((i) => i.id));
  const open = plan.items.filter((i) => !i.done && !booked.has(i.id));
  return { files: filesOf(open), ranked: filesOf(open.toSorted(shortestFirst)) };
};

export const planJsonFiles = (text, ledger) => planJsonListing(text, ledger)?.files ?? null;

/** The entries an item names, as one comparable value: each by its key (logic.mjs entryKey), as a set. */
const names = (list) => [...new Set(list.map(entryKey))].sort().join("\u0000");
/** Whether a plan item says what the ledger's does: its text, and the same entries however they are written or ordered. */
const same = (a, b) => a.text === b.text && names(a.acceptance) === names(b.acceptance);

/**
 * Why `done` (a plan item's claim that merged PR `n` already delivered it) cannot stand, or "": the PR must be merged
 * and this Objective's, its head branch `pendulum/<issue>` or a followed record naming it. `merged`: what GitHub says of
 * each such PR, `{[n]: {merged, head}}` (a PR it was not asked about counts as unknown); `followed`: the followed PRs.
 */
export function doneFault(id, n, { issue, merged = {}, followed = [] }) {
  const pr = merged[n];
  if (!pr?.merged) return `item ${id} is marked done by PR #${n}, which is not merged`;
  if (pr.head !== `pendulum/${issue}` && !followed.includes(n)) return `item ${id} is marked done by PR #${n}, which is no PR of this Objective`;
  return "";
}

/**
 * The PR numbers plan.json's items mark `done`, for the caller to read before planExit; [] for a plan that does not
 * parse. An item `ledger` has booked is left out: revise never asks what its `done` names.
 */
export const doneIn = (text, ledger = null) => {
  const p = parsePlan(text);
  const booked = new Set((ledger?.items ?? []).filter((i) => i.pr).map((i) => i.id));
  return p.error ? [] : [...new Set(p.items.filter((i) => !booked.has(i.id)).map((i) => i.done).filter(Boolean))];
};

/** The part (the PR, in order) that delivers an item: its `part`, 1 when the plan gives none. */
export const partOf = (i) => i.part ?? 1;

/**
 * The open `items` with their parts numbered as the PRs that deliver them (#1325): the plan's labels in order, the
 * lowest open one being PR `parts + 1` (the merged parts before it, as partBrief counts them), and an item with no
 * `part` in the lowest open part. A booked or dropped item keeps its own.
 */
function numberParts(items, parts) {
  const open = items.filter((i) => !i.pr && !i.dropped);
  const given = open.map((i) => i.part).filter((p) => p != null);
  const low = given.length ? Math.min(...given) : 0;
  const order = [...new Set(open.map((i) => i.part ?? low))].sort((a, b) => a - b);
  for (const i of open) i.part = parts + 1 + order.indexOf(i.part ?? low);
}

/**
 * The PRs a plan.json text needs, counted at plan time (#1325): the merged `parts` plus its open parts, each distinct
 * `part` among the items neither marked `done` nor booked in `ledger` (an item with none joins the lowest), or null when
 * the text does not parse.
 */
export function partsNeeded({ ledger = null, planText, parts = 0 }) {
  const plan = parsePlan(planText);
  if (plan.error) return null;
  const booked = new Set((ledger?.items ?? []).filter((i) => i.pr).map((i) => i.id));
  const open = plan.items.filter((i) => !i.done && !booked.has(i.id));
  return parts + (open.length ? Math.max(1, new Set(open.map((i) => i.part).filter((p) => p != null)).size) : 0);
}

/**
 * The plan-time hold on a plan past `maxParts` (#1325), or null: the PRs it needs (partsNeeded) above the max_parts
 * setting Block the stage, so the owner raises max_parts or narrows the issue. Its caller holds it only while the part
 * is unbuilt (worker.mjs, local.mjs): a built part delivers.
 */
export function partsBlock({ ledger = null, planText, parts = 0, maxParts }) {
  const needed = typeof planText === "string" ? partsNeeded({ ledger, planText, parts }) : null;
  if (needed === null || !(needed > maxParts)) return null;
  return { partsNeeded: needed, reason: `the plan needs ${needed} PRs (${parts ? `${parts} merged and ` : ""}${needed - parts} open part${needed - parts === 1 ? "" : "s"}), more than max_parts (${maxParts}) allows: raise max_parts or narrow the issue, then resume` };
}

/**
 * The ledger after a parsed plan (parsePlan) revises `ledger` (null: there is none yet, so the plan is its first
 * revision), against the issue's acceptance `entries` (logic.mjs acceptanceEntries; [] when the issue has no Acceptance
 * section, so no entry can be checked). An item a merge booked stays as the ledger has it, whatever the plan says of it
 * (`kept`: the ids it reworded, left out, dropped or marked done by another PR), since what merged is no longer the
 * plan's to change (#1649); moved to another part, it is an error, as the work left needs an id of its own. An entry
 * only merged items serve keeps its recorded proof when the plan states none. An open one may change, and leaves only by `drop` with a reason; a dropped id never comes
 * back. A new id is an added item. Every open item lists its `files`. Every live item names only entries the issue has (none when it has no Acceptance section);
 * when it has some, every live item serves one, every entry is served by a live item and has one proof (`proofs`,
 * kept as the plan states them). An open item marked `done`
 * (doneFault: `issue`, `merged`, `followed`) is booked to that PR at once. At most ITEMS_MAX live items, and records
 * that fit RECORDS_ROOM. Its open parts are numbered from the merged `parts` (numberParts). The revision
 * (what was added, changed, found done and dropped, `at`, by `pr`) is recorded when anything changed; the newest
 * REVISIONS_MAX are kept. Returns `{ledger, changed, kept}` or `{error}`.
 */
export function revise(ledger, plan, entries = [], { at = new Date().toISOString(), pr = null, issue = null, merged = {}, followed = [], parts = 0, toolchain, toolchainPaths } = {}) {
  const was = ledger?.items ?? [];
  const byId = new Map(was.map((i) => [i.id, i]));
  const keys = new Map(entries.map((e) => [entryKey(e.id), e.id]));
  const dropping = new Map(plan.drop.map((d) => [d.id, d.reason]));
  const listed = new Map(plan.items.map((i) => [i.id, i]));
  const added = [];
  const changed = [];
  const dropped = [];
  const done = [];
  const kept = [];
  const items = [];
  for (const old of was) {
    const now = listed.get(old.id);
    if (old.dropped) {
      if (now) return { error: `item ${old.id} was dropped; add the work under a new id` };
      items.push(old);
      continue;
    }
    if (old.pr) {
      // Moved to another part, it is work the plan still wants done: kept as merged, that work would be lost.
      if (now?.part && !now.done && now.part !== partOf(old)) return { error: `item ${old.id} is delivered by merged PR #${old.pr} and cannot move to part ${now.part}; add the work left under a new id` };
      if (!now || dropping.has(old.id) || !same(old, now) || (now.done && now.done !== old.pr)) kept.push(old.id);
      items.push(old);
      continue;
    }
    if (dropping.has(old.id)) {
      if (now) return { error: `item ${old.id} is both listed and dropped` };
      items.push({ ...old, dropped: dropping.get(old.id) });
      dropped.push({ id: old.id, reason: dropping.get(old.id) });
      continue;
    }
    if (!now) return { error: `item ${old.id} is missing from plan.json: keep it, or drop it with a reason` };
    if (!same(old, now)) changed.push(old.id);
    items.push({ ...now, acceptance: same(old, now) ? old.acceptance : now.acceptance });
  }
  for (const d of plan.drop) if (!byId.has(d.id)) return { error: `plan.json drops item ${d.id}, which the plan does not have` };
  for (const i of plan.items) {
    if (byId.has(i.id)) continue;
    items.push({ ...i });
    added.push(i.id);
  }
  // An open item names entries the issue has, each by its id there; a booked one keeps what it was booked with.
  for (const i of items) {
    if (i.pr || i.dropped) continue;
    // A sync may have cut the ledger further. The stage's count goes with the list it returns.
    if (i.filesOmitted > (byId.get(i.id)?.filesOmitted ?? 0)) delete i.filesOmitted;
    const unknown = i.acceptance.find((a) => !keys.has(entryKey(a)));
    if (unknown !== undefined) return { error: keys.size ? `item ${i.id} names acceptance entry ${unknown}, which the issue does not have (its entries: ${[...keys.values()].join(", ")})` : `item ${i.id} names acceptance entry ${unknown}, but the issue has no Acceptance entries: give each item \`"acceptance": []\`` };
    if (keys.size && !i.acceptance.length) return { error: `item ${i.id} serves no acceptance entry` };
    i.acceptance = [...new Set(i.acceptance.map((a) => keys.get(entryKey(a))))];
    if (i.done) {
      const fault = doneFault(i.id, i.done, { issue, merged, followed });
      if (fault) return { error: fault };
      i.pr = i.done;
      done.push(i.id);
    }
    delete i.done;
    // What it changes, as a list Pendulum reads: the overlap and the fix-pass fence never read the plan's prose.
    if (!i.pr && !i.files) return { error: `item ${i.id} has no \`files\` list: name each file it changes from the repository's root, [] for none` };
  }
  if (keys.size) {
    const served = new Set(items.filter((i) => !i.dropped).flatMap((i) => i.acceptance.map(entryKey)));
    const unserved = entries.filter((e) => !served.has(entryKey(e.id))).map((e) => e.id);
    if (unserved.length) return { error: `acceptance entr${unserved.length === 1 ? "y" : "ies"} ${unserved.join(", ")} ${unserved.length === 1 ? "is" : "are"} served by no plan item` };
  }
  // Where each entry is proved (proofs.mjs): one proof for every entry the issue has, each named by its id there.
  const proofs = [];
  for (const p of plan.proofs || []) {
    if (!keys.has(entryKey(p.entry))) return { error: keys.size ? `plan.json gives a proof of acceptance entry ${p.entry}, which the issue does not have (its entries: ${[...keys.values()].join(", ")})` : `plan.json gives a proof of acceptance entry ${p.entry}, but the issue has no Acceptance entries: give it \`"proofs": []\`` };
    const id = keys.get(entryKey(p.entry));
    if (proofs.some((x) => x.entry === id)) return { error: `plan.json gives acceptance entry ${id} two proofs` };
    proofs.push({ ...p, entry: id });
  }
  const open = new Set(items.filter((i) => !i.pr && !i.dropped).flatMap((i) => i.acceptance.map(entryKey)));
  for (const p of ledger?.proofs ?? []) {
    const id = keys.get(entryKey(p.entry));
    if (id !== undefined && !open.has(entryKey(id)) && !proofs.some((x) => x.entry === id)) proofs.push({ ...p, entry: id });
  }
  // In the issue's order, so another order of the same proofs is no change.
  proofs.sort((a, b) => entries.findIndex((e) => e.id === a.entry) - entries.findIndex((e) => e.id === b.entry));
  const unproved = entries.filter((e) => !proofs.some((p) => p.entry === e.id)).map((e) => e.id);
  if (unproved.length) return { error: `acceptance entr${unproved.length === 1 ? "y" : "ies"} ${unproved.join(", ")} ${unproved.length === 1 ? "has" : "have"} no proof in plan.json's \`proofs\`` };
  numberParts(items, parts);
  const live = items.filter((i) => !i.dropped).length;
  if (!live) return { error: "the plan has no item left that is not dropped" };
  if (live > ITEMS_MAX) return { error: `the plan has ${live} items, more than the ${ITEMS_MAX} one ledger holds: split the Objective into smaller ones` };
  const revisions = [...(ledger?.revisions ?? [])];
  const any = added.length || changed.length || dropped.length || done.length;
  if (any) revisions.push({ at, ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}), ...(added.length ? { added } : {}), ...(changed.length ? { changed } : {}), ...(done.length ? { done } : {}), ...(dropped.length ? { dropped } : {}) });
  // A change of proofs or of an open item's files alone is written, with no revision: the revisions record what is
  // delivered and what is left.
  const reproved = JSON.stringify(proofs) !== JSON.stringify(ledger?.proofs ?? []);
  const { ledger: next, error } = planRecords({ items, revisions: revisions.slice(-REVISIONS_MAX), proofs }, null, { toolchain, toolchainPaths });
  if (error) return { error };
  const refiled = next.items.some((i) => filesChanged(i, byId.get(i.id)));
  return { ledger: next, changed: !!any || reproved || refiled, kept };
}

/** File lists, omissions and part numbers can change independently of the item's text. */
function filesChanged(item, old) {
  return old && (item.filesOmitted !== old.filesOmitted || JSON.stringify(item.files) !== JSON.stringify(old.files) || partOf(item) !== partOf(old));
}

/** The log line of the merged items a plan.json changed (revise `kept`), or "" for none. */
export const keptLine = (kept) => (kept?.length ? `plan ledger: plan.json changed item(s) already merged (${kept.join(", ")}); each stays as it was delivered` : "");

/** The ledger's open items' ids: neither booked by a merge nor dropped. */
export const openItems = (ledger) => (ledger?.items ?? []).filter((i) => !i.pr && !i.dropped).map((i) => i.id);

/** What is left once `claim` (item ids) is booked too: the open items it does not name. The Objective is finished when none is. */
export const leftAfter = (ledger, claim = []) => openItems(ledger).filter((id) => !(claim || []).includes(id));

/** The claim PR `pr` carries: the newest of its exit records that names one (`delivers`), else none. */
export const claimOf = (exits, pr) => (exits || []).findLast((x) => x.pr === pr && Array.isArray(x.delivers))?.delivers ?? [];

/**
 * Why `claim` (exit.json's `delivers`) cannot stand against `ledger`, or "": an empty claim, an id the plan does not
 * have, one that was dropped, one a merged PR already delivered, or a claim that is not exactly the items of the
 * lowest open part (partOf, #1325): one PR delivers one part.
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
  const open = ledger.items.filter((i) => !i.pr && !i.dropped);
  const part = Math.min(...open.map(partOf));
  const due = open.filter((i) => partOf(i) === part).map((i) => i.id);
  if (due.length !== claim.length || due.some((id) => !claim.includes(id))) return `the exit record claims ${claim.join(", ")}, but a PR delivers exactly the plan's lowest open part, part ${part}: items ${due.join(", ")}. Claim those, or move the items this PR does not deliver to a later \`part\` in plan.json`;
  return "";
}

/** The ledger with `claim` booked to merged PR `pr`: each open item it names gets the PR; nothing else changes. */
export const book = (ledger, pr, claim = []) => ({ ...ledger, items: ledger.items.map((i) => (!i.pr && !i.dropped && claim.includes(i.id) ? { ...i, pr } : i)) });

/**
 * What a work stage's exit leaves of the plan, from what it holds: the plan comment's `ledger` (null for none), the
 * plan.json the harness wrote (`planText`, null for none), the issue's acceptance `entries`, the exit record's `claim`
 * (`delivers`), the `exit` kind, the merged parts so far (`parts`), whether this exit must claim (`claims`: a delivery,
 * a wait on the base or a Question that leaves a PR; never a send-back's rebase, whose PR's claim stands), the
 * revision's `at` and `pr`, and what checks an item marked `done` (revise: `issue`, `merged`, `followed`). `facts`
 * (proofs.mjs proofFacts, or null: none checked): what this stage runs, which a proof plan.json states for an entry this
 * stage proves must name (proofs.mjs misnamed, #1136). Returns `{ledger, write, delivers, fault, fix}`: the ledger to
 * keep (`write` when it changed), the claim to record (null for none), and why the exit Blocks ("" when it does not),
 * with its `fix`, the fault's `kind`: "plan" (plan.json) or "claim" (`delivers`, with the plan's open `items`), and its
 * `key`, the fault whole (planExitAsked compares them); and `kept`, revise's. A Blocked exit keeps its own reason: what of its plan and claim
 * stands is kept, and nothing else Blocks it. Only its unproven-entry hold (`held`, decideExit's `unprovenEntries`) is
 * checked against `facts`: a proof of a held entry that names what this stage does not run is still the plan's fault,
 * so a restated `unrun` turns the hold into the plan-time Question (proofs.mjs lateQuestion).
 */
export function planExit({ ledger = null, planText = null, entries = [], claim, exit, parts = 0, claims = true, at, pr = null, issue = null, merged = {}, followed = [], facts = null, held = [], toolchain, toolchainPaths }) {
  const blocked = exit === "blocked";
  if (!ledger && parts > 0) return { ledger: null, write: false, delivers: null, fault: blocked ? "" : NO_LEDGER, fix: NO_LEDGER_FIX };
  let next = ledger;
  let write = false;
  let fault = "";
  let key = "";
  let off = [];
  let kept = [];
  if (planText !== null && planText !== undefined) {
    const parsed = parsePlan(planText);
    const r = parsed.error ? parsed : revise(ledger, parsed, entries, { at, pr, issue, merged, followed, parts, toolchain, toolchainPaths });
    if (r.error) [fault, key] = [`the plan (plan.json) cannot stand: ${r.error}`, r.error];
    else {
      ({ ledger: next, changed: write, kept } = r);
      const holds = new Set((held || []).map(entryKey));
      off = facts ? misnamed(parsed, entries, facts).filter((u) => !blocked || holds.has(entryKey(u.entry))) : [];
    }
  } else if (!ledger) fault = key = "the plan (plan.json) cannot stand: the stage wrote no $PENDULUM_OUT/plan.json";
  // A proof that names what this stage does not run is the plan's to fix, as a shape fault is (#1136).
  const misfault = off.length ? { fault: `the plan (plan.json) cannot stand: ${misnamedText(off, facts)}`, fix: null, kind: "plan", key: JSON.stringify(off) } : null;
  if (misfault && !blocked) [fault, key] = [misfault.fault, misfault.key];
  const given = Array.isArray(claim) ? [...new Set(claim.filter((c) => typeof c === "string"))] : null;
  const claimed = fault || !next ? "" : given?.length || claims ? claimFault(next, given) : "";
  const delivers = given?.length && !claimed ? given : null;
  if (blocked) return { ledger: fault ? ledger : next, write: !fault && write, delivers: fault ? null : delivers, fault: "", fix: null, ...misfault };
  if (fault) return { ledger, write: false, delivers: null, fault, fix: null, kind: "plan", key };
  if (claimed) return { ledger, write: false, delivers: null, fault: claimed, fix: null, kind: "claim", key: claimed, items: next.items.filter((i) => !i.pr && !i.dropped) };
  return { ledger: next, write, delivers, fault: "", fix: null, kept };
}

/** The file Pendulum hands every stage beside issue.md (#858): the issue's acceptance entries as the ledger reads them. */
export const ENTRIES_FILE = "acceptance.json";

/** $PENDULUM_IN/acceptance.json: `[{id, text}]`, each entry's id (logic.mjs acceptanceEntries) and its whole text. */
export const entriesIn = (entries) => `${JSON.stringify(entries.map((e) => ({ id: e.id, text: e.text })), null, 2)}\n`;

/** The ids a plan fault (planExit `kind` "plan") is about: the issue's acceptance entries, or the claim's: the plan's open items. */
const faultIds = (end, entries) => (end.kind === "claim" ? `The plan's open items, by id: ${idList(end.items)}` : entries.length ? `The issue's acceptance entries, by id: ${idList(entries)}` : "The issue has no acceptance entries.");

/** A plan or claim fault as it Blocks (#858): the fault, then every id it is about with the start of its text. */
export const faultText = (end, entries) => `${end.fault}. ${faultIds(end, entries)}`;

/**
 * A re-ask of a plan or claim fault at a work stage's exit (#858), as the same session gets it: the fault, the
 * acceptance entries by id with their whole text, the plan's open items on a claim fault, and what to fix. Ids only:
 * Pendulum never reads an entry's words for its id.
 */
export function planFixPrompt(end, entries) {
  const lines = (list) => list.map((x) => `- ${x.id}: ${String(x.text ?? "").replace(/\s+/g, " ").trim()}`).join("\n");
  const told = entries.length ? `The issue's acceptance entries, by id (also in $PENDULUM_IN/${ENTRIES_FILE}):\n${lines(entries)}` : 'The issue has no acceptance entries: every plan item has "acceptance": [].';
  const items = end.kind === "claim" ? `\n\nThe plan's open items, by id:\n${lines(end.items)}\n\nA PR delivers exactly the plan's lowest open part (each item's \`part\` in plan.json): "delivers" names all its items and no other, or plan.json moves an item this PR does not deliver to a later part.` : "";
  return `Pendulum checked your plan ledger at your exit and it cannot stand: ${end.fault}.\n\n${told}${items}\n\nFix $PENDULUM_OUT/${PLAN_FILE} so that each item's "acceptance" names entries only by the ids above, "proofs" states each entry's proof once by those ids, naming a command or check only as the task card lists them, and so that the exit record's "delivers" in $PENDULUM_OUT/exit.json names only the plan's item ids this PR delivers (write exit.json if it is missing, as your exit record; keep the rest of it as it is). Change no code, commit nothing and run nothing else. Then reply with only: done.`;
}

/**
 * planExit at a work stage's exit with its re-asks (#858, #1136): `check()` runs planExit on the hand-off files as they
 * stand; a plan or claim fault the harness made (not one with a `fix`, Pendulum's own) is put to the same session through
 * `ask(prompt)` (planFixPrompt), which reads $PENDULUM_OUT again and resolves true when the harness ran, false when it
 * could not be asked (the stage's max_usd or wall clock has none left, session.mjs harnessAsker; null `ask`: none can be,
 * as with `--here`); then `check()` again. A fault the harness made goes back to it while each ask leaves a fault not
 * seen before (planExit's `key`, the fault whole): one it already had, the same or an earlier one (a cycle), is the
 * session's answer to it, and the same facts would get the same answer. A fault left then Blocks, its reason listing the ids (faultText). Returns planExit's answer, or null when a `check()` answered
 * null (its read failed, and its caller Blocked on that). What `ask` throws is not caught.
 */
export async function planExitAsked(check, entries, ask = null) {
  let end = await check();
  const seen = new Set();
  while (end?.fault && !end.fix && ask) {
    seen.add(end.key);
    if (!(await ask(planFixPrompt(end, entries)))) break;
    end = await check();
    if (end?.fault && seen.has(end.key)) break;
  }
  if (!end) return null;
  return end.fault && !end.fix ? { ...end, fault: faultText(end, entries) } : end;
}

/**
 * The ledger's hidden line on the plan comment: `<` and `>` are JSON escapes, so no item text closes the comment, and
 * so are the line separators JSON leaves as they are, so the record stays one line.
 */
export const ledgerLine = (ledger) => `<!-- pendulum:plan-ledger ${JSON.stringify({ items: ledger.items, revisions: ledger.revisions ?? [], proofs: ledger.proofs ?? [] }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")} -->`;
// GitHub's web editor saves a comment with CRLF line ends: the `\r` is no part of the record.
const LINE = /^<!-- pendulum:plan-ledger (\{.*\}) -->\r?$/m;

/** The ledger a plan comment's body carries (ledgerLine), or null: none, or one that does not read as a ledger. */
export function ledgerIn(body) {
  const m = LINE.exec(String(body ?? ""));
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    const ok = (i) => i && typeof i.id === "string" && typeof i.text === "string" && Array.isArray(i.acceptance) && (i.pr === undefined || Number.isInteger(i.pr)) && (i.dropped === undefined || typeof i.dropped === "string") && (i.files === undefined || (Array.isArray(i.files) && i.files.every(planPath))) && (i.filesOmitted === undefined || (Number.isSafeInteger(i.filesOmitted) && i.filesOmitted > 0)) && (i.part === undefined || (Number.isSafeInteger(i.part) && i.part > 0));
    if (!Array.isArray(v?.items) || !v.items.every(ok)) return null;
    const proof = (p) => p && typeof p.entry === "string" && PROOF_BY.includes(p.by);
    return { items: v.items, revisions: Array.isArray(v.revisions) ? v.revisions : [], proofs: Array.isArray(v.proofs) ? v.proofs.filter(proof) : [] };
  } catch {
    return null;
  }
}

const fileCount = (i) => (i.files?.length ?? 0) + (i.filesOmitted ?? 0);
const shortestFirst = (a, b) => fileCount(a) - fileCount(b);

const filesOf = (items) => [...new Set(items.flatMap((i) => i.files ?? []))];
const openFiles = (ledger) => filesOf((ledger?.items ?? []).filter((i) => !i.pr && !i.dropped));

/**
 * A live plan.json can precede its ledger or differ from it. Only then does it need a second line. Refer to a path
 * the ledger already carries by its position there, so it takes room once even during a revision.
 */
function planFilesLine(ledger, { files, filesOmitted }) {
  if (!filesOmitted && JSON.stringify(files) === JSON.stringify(openFiles(ledger))) return "";
  const positions = new Map((ledger?.items ?? []).flatMap((i) => i.files ?? []).map((f, n) => [f, n]));
  return recordLine("plan-files", { files: files.map((f) => positions.get(f) ?? f), filesOmitted });
}

/** Take a shorter list without changing the item the previous stage booked. */
function keepFiles(item, files) {
  if (!item.files || files.length === item.files.length) return item;
  return { ...item, files, filesOmitted: fileCount(item) - files.length };
}

/**
 * The one choice for both hidden lines, at sync, revision and booking. Each item path takes one place. The live
 * plan shares those places, with its own for any new paths. Keep the fence's names first, then the rest of the
 * open plan (shortest lists first), then the history. Keep each list in its original order.
 */
export function planRecords(ledger, listing = null, fence = {}) {
  const items = ledger?.items ?? [];
  const slots = new Map(items.map((i) => [i, (i.files ?? []).map((path) => ({ path }))]));
  const all = items.flatMap((i) => slots.get(i));
  const open = items.filter((i) => !i.pr && !i.dropped).sort(shortestFirst).flatMap((i) => slots.get(i));
  const known = new Map([...all, ...open].map((s) => [s.path, s]));
  const live = new Map(listing?.files.map((path) => [path, known.get(path) ?? { path }]));
  const first = listing?.ranked?.map((path) => live.get(path)) ?? live.values();
  const current = [...new Set([...first, ...open])];
  const priority = current.filter((s) => fenceFile(s.path, fence));
  const ranked = [...new Set([...priority, ...current, ...all])];
  const render = (count) => {
    const kept = new Set(ranked.slice(0, count));
    const paths = (list) => list.filter((s) => kept.has(s)).map((s) => s.path);
    const next = ledger && { ...ledger, items: items.map((i) => keepFiles(i, paths(slots.get(i)))) };
    const listed = listing ? planFilesLine(next, keepFiles(listing, paths([...live.values()]))) : "";
    const bytes = Buffer.byteLength([listed, next && ledgerLine(next)].filter(Boolean).join("\n"));
    return { ledger: next, listed, bytes };
  };
  return fitRecords(Math.min(FILES_MAX, ranked.length), render);
}

/** Try the full allowance first. When the encoded lines overflow, search for a shorter prefix that fits. */
function fitRecords(high, render) {
  const whole = render(high);
  if (whole.bytes <= RECORDS_ROOM) return whole;
  let low = 0;
  let best = render(low);
  if (best.bytes > RECORDS_ROOM) return { error: `the plan's items and proofs exceed the plan comment's ${RECORDS_ROOM} bytes: split the Objective into smaller ones` };
  while (high - low > 1) {
    const mid = Math.floor((high + low) / 2);
    const candidate = render(mid);
    if (candidate.bytes > RECORDS_ROOM) high = mid;
    else {
      low = mid;
      best = candidate;
    }
  }
  return best;
}

/** The index of the first of `body`'s lines that is the files record (planFilesLine), or -1. */
const filesLineAt = (body) => String(body ?? "").split("\n").findIndex((l) => markerRecord(l, "plan-files"));

/** A live list can be cut before there is a ledger. Otherwise each open item carries its own count. */
export function planFilesOf(body, ledger = ledgerIn(body)) {
  const at = filesLineAt(body);
  if (at < 0) return ledger ? { files: openFiles(ledger) } : null;
  const { files: list, filesOmitted } = markerRecord(String(body).split("\n")[at], "plan-files");
  const paths = (ledger?.items ?? []).flatMap((i) => i.files ?? []);
  const files = Array.isArray(list) && list.map((f) => Number.isInteger(f) ? paths[f] : f);
  if (!files || !files.every(planPath)) return null;
  return Number.isSafeInteger(filesOmitted) && filesOmitted > 0 ? { files, filesOmitted } : { files };
}

/** Where the files record starts in a plan comment's body (planFilesLine), or -1. */
export const planFilesAt = (body) => {
  const at = filesLineAt(body);
  return at < 0 ? -1 : String(body).split("\n").slice(0, at).reduce((n, l) => n + l.length + 1, 0);
};

/** The comments since the Objective's last restart (logic.mjs restartedAt) that carry its plan marker on their first line. */
const planComments = (comments, issue) => {
  const mark = marker(issue, "plan");
  const since = Date.parse(restartedAt(comments || []));
  return (comments || []).filter((c) => (c?.body || "").startsWith(mark) && !(Date.parse(c.created_at) <= since));
};

/**
 * The plan comment among `comments`, the one home of the plan and its ledger, read and written by every route: of the
 * plan comments since the Objective's last restart, those by Pendulum's own login or App (logic.mjs ownRecord: local
 * mode writes as its developer and knows the App by PENDULUM_APP_ID) or a person who can push (trustedAuthor), the
 * newest written (its last update). Null when there is none.
 */
export function planHomeIn(comments, issue) {
  const seen = (c) => Date.parse(c.updated_at ?? c.created_at) || 0;
  return planComments(comments, issue).filter(trustedAuthor).sort((a, b) => seen(b) - seen(a))[0] ?? null;
}

/** The fix when a person's process cannot tell whether an App's plan comment is Pendulum's (planRefusal). */
export const APP_ID_FIX = "Fix by setting the repository variable PENDULUM_APP_ID to your Pendulum App's id (`gh variable set PENDULUM_APP_ID --body <id>`, shown on the App's settings page), or PENDULUM_LOCAL_APP_ID on this machine, then resume.";

/**
 * Why a write to the plan comment must not post one, or null: there is no plan comment it may write (planHomeIn), this
 * process writes as a person (local mode), and an App wrote a plan comment it cannot verify as Pendulum's (its App id
 * unknown, logic.mjs isPendulumApp): a second plan comment would hide that one's ledger. `{reason, fix}`.
 */
export function planRefusal(comments, issue) {
  if (planHomeIn(comments, issue)) return null;
  // Unset is no proof that no App planned here: an Objective begun on Actions has its App's plan.
  const app = pendulumAppId() === null && !selfLogin()?.endsWith("[bot]") ? planComments(comments, issue).find(throughApp) : null;
  if (!app) return null;
  return { reason: `the plan comment is the GitHub App ${app.performed_via_github_app.slug}'s, which this machine cannot verify as Pendulum's App: Pendulum's App id is unknown, so no second plan comment is posted beside it`, fix: APP_ID_FIX };
}

/** Where the ledger starts in a plan comment's body (its hidden line), or -1: the plan text is what comes before it. */
export const ledgerAt = (body) => {
  const m = LINE.exec(String(body ?? ""));
  return m ? m.index : -1;
};

/**
 * $PENDULUM_IN/plan.json gives a later stage the live items with their files and any filesOmitted count, a booked
 * item's PR as `done`, the drops and the proofs. Written back as it stands, it changes nothing.
 */
export function planIn(ledger) {
  const items = ledger.items.filter((i) => !i.dropped).map(({ pr, ...i }) => pr ? { ...i, done: pr } : i);
  const dropped = ledger.items.filter((i) => i.dropped).map((i) => ({ id: i.id, text: i.text, reason: i.dropped }));
  return `${JSON.stringify({ items, dropped, proofs: ledger.proofs ?? [] }, null, 2)}\n`;
}

/**
 * What the reviewer is told of PR `pr`'s part (review.mjs splitPartBrief), from the ledger and the PR's `claim`: null for
 * an Objective one PR delivers whole (nothing booked before it, nothing left after it, no merged part) or with no
 * ledger. Else `{number, last, claimed, deferred, left}`: its 1-based part number (`parts`, the merged parts before it),
 * whether nothing is left after it, the claimed items, the acceptance entries only items left for a later part serve
 * (deferred, not "not met"; none when it claims nothing), the ids of the items left after it, and those items (open).
 */
export function partBrief(ledger, claim = [], { parts = 0 } = {}) {
  if (!ledger || ledger.unread) return null;
  const left = leftAfter(ledger, claim);
  if (!left.length && !parts && !ledger.items.some((i) => i.pr)) return null;
  const live = ledger.items.filter((i) => !i.dropped);
  const entries = [...new Map(live.flatMap((i) => i.acceptance).map((a) => [entryKey(a), a])).values()];
  const deferred = !claim?.length ? [] : entries.filter((e) => live.filter((i) => i.acceptance.some((a) => entryKey(a) === entryKey(e))).every((i) => left.includes(i.id)));
  return { number: parts + 1, last: !left.length, claimed: live.filter((i) => (claim || []).includes(i.id)), deferred, left, open: live.filter((i) => left.includes(i.id)) };
}
