// An Objective's review follow-ups list (#1190): under the safety-only review policy, the findings classed `follow-up`
// are kept as one list on the Objective's issue, in one comment of Pendulum's (`<!-- pendulum:<issue>:follow-ups -->`)
// that each review round updates in place (finding-check.mjs followUpSteps). Its record line holds every item: the
// finding's id, the PR it was raised on, its link, place, author and one line of its text, and how it was settled when
// it was: `declined` (a later part's plan declined it, with a reason) or `deferred` (the sub-issue of the Objective it
// was moved to at the close). An item a plan item names (ledger.mjs, the item's `followUps`) is settled when that item's
// PR merges: the plan ledger shows which part settled it. Pure: no read, no write.
import { isSelf, lastRecord, marker, restartedAt, selfLogin, trustedAuthor } from "./logic.mjs";
import { ledgerIn, planHomeIn } from "./ledger.mjs";

/** The record line's name (logic.mjs recordLine). */
export const FOLLOW_UPS_RECORD = "follow-ups-list";

/** The file Pendulum hands a work stage beside plan.json: the list's open items its plan must settle (followUpsIn). */
export const FOLLOW_UPS_FILE = "follow-ups.json";

/**
 * The follow-ups comment among the Objective's `comments`: since its last restart (logic.mjs restartedAt), Pendulum's
 * own (its login when it has one, else someone who can push), starting with its marker. Null when there is none.
 */
export function followUpsHome(comments, issue) {
  const head = marker(issue, "follow-ups");
  const since = Date.parse(restartedAt(comments || []));
  const ours = (c) => (selfLogin() ? isSelf(c) : trustedAuthor(c)) && String(c?.body ?? "").startsWith(head) && !(Date.parse(c.created_at) <= since);
  return (comments || []).find(ours) ?? null;
}

const item = (i) => i && typeof i === "object" && typeof i.id === "string" && i.id && Number.isInteger(i.pr);

/** The items of a follow-ups comment's `body` (its record line), each `{id, pr, url, place, by, text, declined?, deferred?}`; [] for none. */
export const followUpsIn = (body) => (lastRecord(body, FOLLOW_UPS_RECORD)?.items ?? []).filter(item);

/** Whether a list item is settled on the list itself: declined by a plan, or moved to a sub-issue. */
export const settledOnList = (i) => !!(i.declined || i.deferred);

/**
 * The list's items of Objective `issue` still to settle (followUpsHome, followUpsIn): neither declined nor moved, nor
 * named by a plan item a merge booked (the plan ledger on its plan comment, ledger.mjs planHomeIn).
 */
export function followUpsOpen(comments, issue) {
  const ledger = ledgerIn(planHomeIn(comments, issue)?.body);
  const done = new Set((ledger?.items ?? []).filter((i) => i.pr).flatMap((i) => i.followUps ?? []));
  return followUpsIn(followUpsHome(comments, issue)?.body).filter((i) => !settledOnList(i) && !done.has(i.id));
}

/** $PENDULUM_IN/follow-ups.json: the open items a plan must settle, by id, with what each one asks. */
export const followUpsInFile = (items) => `${JSON.stringify(items.map((i) => ({ id: i.id, pr: i.pr, place: i.place, by: i.by, text: i.text, url: i.url })), null, 2)}\n`;
