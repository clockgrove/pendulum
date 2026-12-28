// Whether anything serve's last whole tick decided on has changed since (#1755). What that tick read is known page by
// page (tick-reads.mjs), so nothing it decided on is left out here for want of being listed.
//
// GitHub's listings of the open Objectives and of the open pull requests, asked again with their ETags, show most
// changes. What a change to each does, established on GitHub's API:
//
//   change                                                         Objectives   pull requests
//   a label added; a comment written, edited or deleted               shown         -
//   a label removed; a blocker or sub-issue closed                    shown         shown
//   a Blocked-by or sub-issue relation added or removed               shown         -
//   on the pull request: a label, a comment (on a line too), draft      -           shown
//   a push to the pull request or its base, a commit status              -           shown
//   a review with a body and no line comment                            -           -
//   a check run or suite, a place in the merge queue                    -           -
//
// Not established, so taken as not shown: a blocker in another repository, a closed blocker that opens again, whether a
// pull request merges cleanly, the board, rulesets, permissions.
//
// So each page the tick read is one of three (shownBy):
//   "listing": one of the two listings, or a page whose changes they show: no read of its own;
//   "page":    asked again with its ETag, which GitHub's rate limit does not count while it is unchanged;
//   "whole":   left to the next whole tick, as every refusal is.
//
// A GraphQL answer has no ETag. What the tick read by it of a pull request in the merge queue or with an open review
// thread, and of a blocker in another repository, is asked again in one request for all of them (github.mjs waitsNow),
// and none is made with no such wait. The board, which only shows the states, is left to the next whole tick.
// A whole tick comes at least every settings interval (local.mjs SETTINGS_EVERY_MS), whatever is asked here.

import { isDeepStrictEqual } from "node:util";
import { pooled } from "./logic.mjs";
import { PROJECTION, STATE_LABELS, labelsKey } from "./reconcile.mjs";

const OBJECTIVES = "objectives";
const PULLS = "pulls";

/** A REST URL of `repo` ("owner/name") as `{path, query}` below the repository, else null. A list's later pages name the repository by its id. */
function below(url, repo) {
  const { pathname, searchParams } = new URL(url);
  const path = pathname.split("/").filter(Boolean);
  // GitHub Enterprise Server's API is under /api/v3.
  if (path[0] === "api") path.splice(0, 2);
  if (path[0] === "repositories") return { path: path.slice(2), query: searchParams };
  return path[0] === "repos" && `${path[1]}/${path[2]}`.toLowerCase() === repo.toLowerCase() ? { path: path.slice(3), query: searchParams } : null;
}

/** Which of the two listings `url` is a page of: OBJECTIVES, PULLS or null. */
function listingOf(url, { repo, label }) {
  const at = below(url, repo);
  if (at?.path.length !== 1 || at.query.get("state") !== "open") return null;
  if (at.path[0] === "issues") return at.query.get("labels") === label ? OBJECTIVES : null;
  return at.path[0] === "pulls" && !at.query.has("head") ? PULLS : null;
}

/** The parts of a pull request whose changes its listing shows; its reviews, and whether it merges (its own page), it does not. */
const PULL_PARTS = new Set(["comments", "commits", "files"]);

/** What shows a change of the page at `url` (above): "listing", "page" or "whole". `issues` and `pulls`: the numbers the two listings hold. */
export function shownBy(url, { repo, label, issues, pulls }) {
  if (listingOf(url, { repo, label })) return "listing";
  const at = below(url, repo);
  if (!at) return "page";
  const [what, name, part] = at.path;
  const n = Number(name);
  if (what === "issues" && !name) {
    // An Objective comes to a state label or leaves it by a label change, which its listing shows.
    return at.query.get("state") === "open" && STATE_LABELS.includes(at.query.get("labels")) ? "whole" : "page";
  }
  // Every comment of the repository: the day's spend, which only a start is weighed on, and a start reads it in its own tick.
  if (what === "issues" && name === "comments") return "whole";
  // Its blockers' page holds those of other repositories too.
  if (what === "issues" && part !== "dependencies" && (issues.has(n) || pulls.has(n))) return "listing";
  // The open pull request of one branch, which the listing of all of them holds.
  if (what === "pulls" && !name) return at.query.get("state") === "open" ? "listing" : "page";
  if (what === "pulls" && pulls.has(n) && PULL_PARTS.has(part)) return "listing";
  return "page";
}

/** What a stage running here moves on its own Objective with each edit of its lease and progress card (reconcile.mjs keptReads `since`). */
const unmoved = (own) => (i) => (own.has(i.number) ? { ...i, updated_at: null } : i);

/**
 * Whether two answers of the Objectives' listing differ only by what the stages of this loop (`own`, their Objectives)
 * edited on their own issues: nothing a tick decides on.
 */
export const onlyOwnEdits = (before, now, own) => !isDeepStrictEqual(before, now) && isDeepStrictEqual(before.map(unmoved(own)), now.map(unmoved(own)));

/** The Objective an item of either listing is of: the issue itself, or the one its pull request's branch names. */
const objectiveOf = (i) => (i.head ? Number(i.head.ref.split("/").at(-1)) : i.number);

/** The Objectives of a listing that wait for a person: any change to one, or to its pull request, may be the answer that starts it. */
const askingIn = (list) => list.filter((i) => i.labels.some((l) => [PROJECTION.Question.label, PROJECTION.Blocked.label].includes(l.name))).map((i) => i.number);

/**
 * Whether a start may have become ready between two answers of a listing: an item came or left, or its labels, its open
 * blockers or its draft state changed, or anything did on one of an Objective in `asking` (askingIn). Those in `own` run already.
 */
export function startMoved(before, now, own, asking = new Set()) {
  const facts = (list) => new Map(list.filter((i) => !own.has(objectiveOf(i))).map((i) => [i.number, [labelsKey(i), i.issue_dependencies_summary?.blocked_by ?? null, i.draft ?? null, asking.has(objectiveOf(i)) ? i.updated_at : null]]));
  return !isDeepStrictEqual(facts(before), facts(now));
}

/** Whether a round asks a wait again (tick-reads.mjs noteWait): a pull request in the merge queue or with an open review thread, a blocker in another repository than `repo`. */
const waited = ({ kind, repo: of, facts }, repo) => (kind === "issue" ? of.toLowerCase() !== repo.toLowerCase() : !!facts.queued || facts.threads?.open > 0);

/** Of a wait's facts as GitHub has them `now`, those the tick read (`facts`). */
const sameFacts = (facts, now) => !!now && Object.keys(facts).every((k) => isDeepStrictEqual(facts[k], now[k]));
/** Its facts that say whether a start may be ready: not the entry's place and progress in the queue. */
const startFacts = ({ entry: _, ...facts }) => facts;

/** What a whole tick read (`reads`, TickReads), to be asked again, its pages `size` at a time. */
export class LastReads {
  constructor({ pages, waits }, { repo, label, size }) {
    this.size = size;
    const all = [...pages.values()];
    const of = { repo, label, issues: new Set(), pulls: new Set() };
    this.listings = [];
    for (const page of all) {
      const list = listingOf(page.url, of);
      if (!list) continue;
      const items = page.text === undefined ? null : JSON.parse(page.text);
      for (const i of items ?? []) (list === PULLS ? of.pulls : of.issues).add(i.number);
      this.listings.push({ page, list, items });
    }
    this.own = all.filter((p) => shownBy(p.url, of) === "page");
    this.reviewsOf = (n) => this.own.filter(({ url }) => below(url, repo)?.path.join("/") === `pulls/${n}/reviews`);
    this.waits = [...waits.values()].filter((w) => waited(w, repo));
  }

  /** Whether both listings were read, without which nothing shows a change. */
  get known() {
    return [OBJECTIVES, PULLS].every((list) => this.listings.some((l) => l.list === list));
  }

  /** Whether one of `pages` has changed, or cannot be read. */
  async pagesMoved(ask, pages) {
    let moved = false;
    await pooled(pages, this.size, async (page) => {
      if (!moved && (await ask.page(page).catch(() => null))?.etag !== page.etag) moved = true;
    });
    return moved;
  }

  /** Whether one of the waits has changed in the facts `of` keeps, asked in one request; null when that failed. None: no request. */
  async waitsMoved(ask, of = (facts) => facts) {
    if (!this.waits.length) return false;
    const now = await ask.waits(this.waits).catch(() => null);
    return now && this.waits.some((w, i) => !sameFacts(of(w.facts), now[i]));
  }

  /**
   * Whether anything the tick read has changed: `ask.page(page)` answers a page as GitHub has it now, `{etag, text}`,
   * `ask.waits(waits)` the facts of the waits (github.mjs waitsNow), and `own` is the Objectives a stage of this loop runs
   * on. The listings first: a change there needs no other read. A read that fails is a change: the tick says why.
   */
  async changed(ask, own) {
    if (!this.known) return true;
    const shown = await Promise.all(this.listings.map(async ({ page, list, items }) => {
      const now = await ask.page(page).catch(() => null);
      return now?.etag !== page.etag && !(now && items && list === OBJECTIVES && onlyOwnEdits(items, JSON.parse(now.text), own));
    }));
    if (shown.includes(true)) return true;
    const [pages, waits] = await Promise.all([this.pagesMoved(ask, this.own), this.waitsMoved(ask)]);
    return pages || waits !== false;
  }

  /**
   * Whether a start may be ready since the tick, from the listings (startMoved), the reviews of an Objective that waits
   * for a person, and the waits. What cannot be read shows none.
   */
  async startReady(ask, own) {
    const lists = await Promise.all(this.listings.map(async ({ page, list, items }) => {
      const now = await ask.page(page).catch(() => null);
      return { list, items, now: !now || now.etag === page.etag ? items : JSON.parse(now.text) };
    }));
    const asking = new Set(lists.filter((l) => l.list === OBJECTIVES).flatMap((l) => [...askingIn(l.items ?? []), ...askingIn(l.now ?? [])]));
    if (lists.some(({ items, now }) => now !== items && (!items || startMoved(items, now, own, asking)))) return true;
    const reviews = lists.filter((l) => l.list === PULLS).flatMap((l) => (l.items ?? []).filter((i) => asking.has(objectiveOf(i))).flatMap((i) => this.reviewsOf(i.number)));
    const [reviewed, waits] = await Promise.all([this.pagesMoved(ask, reviews), this.waitsMoved(ask, startFacts)]);
    return reviewed || waits === true;
  }
}
