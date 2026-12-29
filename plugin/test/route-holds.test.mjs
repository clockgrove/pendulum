import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { whenText } from "../scripts/lib/clock.mjs";
import { routeAccountsText } from "../scripts/lib/accounts.mjs";
import { autoLine, stageAccount } from "../scripts/objective-account.mjs";
import { routeAccountCheck } from "../scripts/lib/objective-trust.mjs";
import { HOLDS_TITLE, OPENING_MS, holdLine, holdText, limitVerdict, ownHolds, personIssues, readingText, readingsToDrop, recordsOf, releaseLine, releaseVerdict, routeLimits, routeTurn, writerChoice } from "../scripts/lib/route-holds.mjs";
import { accountHolds } from "../scripts/lib/holds.mjs";
import { usageLimitExit } from "../scripts/lib/session.mjs";
import { USAGE_LIMIT } from "../scripts/lib/harness.mjs";
import { accountWaitOf, accountWaitMark, accountWaitVerdict, waitBack } from "../scripts/lib/account-wait.mjs";
import { holdsIssueVerdict } from "../scripts/doctor.mjs";
import { setSelf, stageSpendLine } from "../scripts/lib/logic.mjs";

// Per-account holds and automatic account choice on GitHub Actions and the cloud sandbox (#268): each decision driven
// with GitHub's data (the holds issue's comments, the issues found, the Objective's labels and timeline) as plain values.
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const BOT = "pendulum-test[bot]";
const THREE = JSON.stringify({ claude: ["claude", "claude-2", "claude-3"] });
const TWO = JSON.stringify({ claude: ["claude", "claude-2"] });
const H = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const KIRK = { login: "kirk", type: "User", id: 7 };

/** A hold record as Pendulum's App writes it (holds.mjs's fields), as a comment on the holds issue by `by`. */
const holdComment = (id, r, by = BOT) => ({ id, user: { login: by, type: by.endsWith("[bot]") ? "Bot" : "User" }, body: `${holdLine({ harness: "claude", streak: 0, ...r })}\nPendulum: held`, created_at: iso(r.at), updated_at: iso(r.at) });
/** Pendulum's holds issue (#50) as the App left it: its own, closed, locked, labelled. */
const holdsIssue = (extra = {}) => ({ number: 50, title: HOLDS_TITLE, user: { login: BOT, type: "Bot" }, state: "closed", locked: true, labels: [{ name: "pendulum:account-holds" }], created_at: iso(Date.now() - 24 * H), ...extra });
/** Who can push: kirk alone (pushCheck's answer). */
const canPush = async (login) => login === "kirk";
/** The holds the comments of the holds issue give at `now` (readHolds over one issue). */
const storeOf = async (comments, now, own) => {
  const r = await recordsOf(comments, { now, canPush, ...(own ? { own } : {}) });
  return accountHolds({ seed: [...r.records, ...r.releases], readings: r.readings });
};
/** The Objective's labels and timeline (each label applied by kirk, then `events`), and who can push, as plain answers. */
const gh = (labels, events = []) => ({
  labelers: async (_r, _n, names) => Object.fromEntries(names.map((n) => [n, { actor: KIRK }])),
  permission: async (_r, login) => (login === "kirk" ? "write" : "read"),
  timeline: async () => [...labels.map((name, i) => ({ event: "labeled", label: { name }, created_at: iso(Date.UTC(2026, 10, 15, 0, i)), actor: KIRK })), ...events],
});

/** The account step's pick (stageAccount) for Objective #8, the holds issue's `comments` (null: unreadable) its holds read. */
async function pick({ labels = ["pendulum:objective"], accounts = THREE, auto = "1", comments = [], harness = "claude", now = Date.now() } = {}) {
  let asked = 0;
  const holds = async () => {
    asked++;
    if (comments === null) throw new Error("HTTP 403");
    return { store: await storeOf(comments, now) };
  };
  const read = { issue: async () => ({ labels: labels.map((name) => ({ name })) }), gh: gh(labels), holds, starts: async () => new Map() };
  const r = await stageAccount({ repo: REPO, issue: "8", harness, accounts, rendered: routeAccountsText(accounts), opts: {}, env: { PENDULUM_AUTO_ACCOUNT: auto }, now, read });
  return { r, asked, account: r.account, log: r.auto ? autoLine(r) : "" };
}

test("a usage limit holds its account until its reset: the record and its words as written, read back from the comments alone; a forgotten one goes (#268)", async () => {
  setSelf(BOT);
  const now = Date.UTC(2026, 10, 15, 12);
  let made;
  const until = accountHolds({ onPut: (r) => (made = r) }).limit({ harness: "claude", account: "claude-2", reset: now + 3 * H, now, window: "five_hour" });
  assert.equal(until, now + 3 * H);
  assert.match(`${holdLine(made)}\n${holdText(made, { kind: "limit", harness: "claude", account: "claude-2", until })}`, /^<!-- pendulum:account-hold \{.*"account":"claude-2".*\} -->\nPendulum: account `claude-2` \(Claude Code\) reached its usage limit \(five_hour\); it is held until /);
  const a = holdComment(1, made);
  accountHolds({ onPut: (r) => (made = r) }).limit({ harness: "claude", account: "claude", reset: now + 2 * H, now });
  const b = holdComment(2, made);
  const gu = accountHolds({ onPut: (r) => (made = r) }).spent({ harness: "claude", account: "claude-3", now });
  assert.match(holdText(made, { kind: "spent", harness: "claude", account: "claude-3", until: gu }), /reached its usage limit with no reset reported; automatic account choice passes it over until /);
  const c = holdComment(3, made);
  // A later job, fresh: every hold read back from the comments alone.
  const later = await storeOf([a, b, c], now + H);
  assert.equal(later.until("claude-2", now + H), now + 3 * H);
  assert.equal(later.until("claude", now + H), now + 2 * H);
  assert.equal(later.until("claude-3", now + H), null, "a guess is no hold");
  assert.equal((await storeOf([a, b, c], now + 30 * 60_000)).avoidUntil("claude-3", now + 30 * 60_000), now + H, "a no-reset limit is passed over for an hour");
  assert.equal((await storeOf([a, b, c], now + 3 * H + 1)).until("claude-2", now + 3 * H + 1), null, "past the reset: free again");
  // An hour past its end a hold is forgotten (a guess a day: #332): the next writer deletes its comment.
  assert.deepEqual((await recordsOf([a, b, c], { now: now + 5 * H, canPush })).forgotten, [1, 2]);
});

test("only Pendulum's own comments on its own locked holds issue count: a pasted record, another login's issue, or an unlocked one holds nothing (#268)", async () => {
  setSelf(BOT);
  const now = Date.now();
  const r = { account: "claude", until: now + 2 * H, at: now - 60_000 };
  assert.equal((await storeOf([holdComment(1, r)], now)).until("claude", now), now + 2 * H, "Pendulum's own: held");
  assert.equal((await storeOf([holdComment(1, r, "kirk")], now)).until("claude", now), null, "a person's pasted record");
  assert.equal(ownHolds(holdsIssue(), true), true);
  assert.equal(ownHolds(holdsIssue({ user: { login: "kirk", type: "User" } }), true), false, "an issue another login opened");
  assert.equal(ownHolds(holdsIssue({ locked: false }), true), false, "an unlocked one, on Actions");
  assert.equal(ownHolds(holdsIssue({ locked: false }), false), true, "off Actions, unlocked counts");
  assert.equal(ownHolds(holdsIssue({ title: "Pendulum: account holds (copy)" }), true), false);
  assert.equal(ownHolds(holdsIssue({ pull_request: {} }), true), false);
  // A record held to this clock: an end past the longest window is cut to it, never a hold for ever.
  assert.ok((await storeOf([holdComment(1, { ...r, until: now + 400 * 24 * H })], now)).until("claude", now) <= now + 8 * 24 * H);
});

test("the account step: with the setting on, a stage with no pin starts on a free account, the least recently limited, else its Objective's turn; all held, the one that resets first; a pin wins (#268)", async () => {
  setSelf(BOT);
  const now = Date.now();
  // Nothing held: Objective #8's turn of three accounts (routeTurn, a hash of its number: 0 here), claude.
  assert.equal(routeTurn(8, 3), 0);
  const free = await pick({ now });
  assert.equal(free.account, "claude");
  assert.match(free.log, /automatic account choice: account claude/);
  // claude held: of the free ones, the next in the turn.
  const held1 = holdComment(1, { account: "claude", until: now + 2 * H, at: now - 60_000 });
  const one = await pick({ comments: [held1], now });
  assert.equal(one.account, "claude-2");
  assert.match(one.log, /claude held until/);
  // claude-2 limited an hour ago, its hold over: never-limited claude-3 goes first, ahead of the turn.
  const old = holdComment(2, { account: "claude-2", until: now - 10 * 60_000, at: now - H });
  assert.equal((await pick({ comments: [held1, old], now })).account, "claude-3");
  // A no-reset limit's guess is passed over as a hold is.
  const guess = holdComment(3, { account: "claude-3", until: now + H, at: now - 60_000, guess: true, streak: 1 });
  assert.equal((await pick({ comments: [held1, old, guess], now })).account, "claude-2");
  // Every one held: the one whose hold ends first; the stage runs there as with one account.
  const all = [held1, holdComment(4, { account: "claude-2", until: now + 3 * H, at: now - 60_000 }), holdComment(5, { account: "claude-3", until: now + H, at: now - 60_000 })];
  const allHeld = await pick({ comments: all, now });
  assert.equal(allHeld.account, "claude-3");
  assert.match(allHeld.log, /every account of this harness is held, so this stage runs on account claude-3, whose hold ends first/);
  // A trusted pin wins, held or not: no holds read for it.
  const pinned = await pick({ labels: ["pendulum:objective", "pendulum:account:claude"], comments: [held1], now });
  assert.deepEqual([pinned.account, pinned.asked], ["claude", 0]);
  // The holds unreadable: it picks as if none is held, and says so.
  const unread = await pick({ comments: null, now });
  assert.equal(unread.account, "claude");
  assert.match(unread.log, /could not read the account holds .*picks as if none is held: account claude/);
});

test("#391: a stage's quota reading is kept on the holds issue, replacing its account's earlier one; the account step picks the free account with the most quota left, ahead of the Objective's turn; a stale or pasted reading counts for nothing", async () => {
  setSelf(BOT);
  const now = Date.now();
  const env = { PENDULUM_ACCOUNTS: THREE, PENDULUM_AUTO_ACCOUNT: "1" };
  let id = 10;
  const reading = (account, used, reset = now + 48 * H) => {
    const r = accountHolds().reading({ harness: "claude", account, now, windows: { seven_day: { used, resetsAt: reset } } });
    return { id: ++id, user: { login: BOT, type: "Bot" }, body: readingText(r, { harness: "claude", account, silent: false }), created_at: iso(now), updated_at: iso(now) };
  };
  const first = reading("claude", 0.9);
  assert.match(first.body, /^<!-- pendulum:quota \{.*"account":"claude".*\} -->\nPendulum: account `claude` \(Claude Code\) has used 90% of seven_day until /);
  const two = reading("claude-2", 0.2);
  const three = reading("claude-3", 0.5, now + 4 * H);
  // A later reading of claude replaces its earlier one, and one of an account no longer declared goes too.
  const read = await recordsOf([first, two, three, { ...reading("claude-9", 0.1) }], { now, canPush });
  assert.deepEqual(readingsToDrop(read.readings, "claude", ["claude", "claude-2", "claude-3"]), [first.id, 14]);
  assert.deepEqual(readingsToDrop(read.readings, "claude", null), [first.id], "with no declaration: its own alone");
  // Another harness's reading, or none, writes nothing (decided before any read).
  const at = routeLimits({ repo: REPO, issue: 8, stage: "work", harness: "claude", account: "claude", env, opts: {} });
  assert.equal(await at.reading({ harness: "codex", windows: { "codex/primary": { used: 0, resetsAt: now + H } } }), null);
  assert.equal(await at.reading(null), null);
  const comments = [two, three, reading("claude", 0.95)];
  const store = await storeOf(comments, now);
  assert.ok(Math.abs(store.left("claude", now) - 0.05) < 1e-9);
  assert.equal(store.left("claude-3", now + 5 * H), null, "past its window's reset: stale");
  // Objective #8's turn is claude (routeTurn); claude-2 has the most left.
  const r = await pick({ comments, now });
  assert.equal(r.account, "claude-2");
  assert.match(r.log, /automatic account choice: account claude-2, 80% of its quota left as its provider last reported/);
  // A reading pasted by a person, or edited since Pendulum wrote it, counts for nothing.
  const pasted = (by, edited = false) => ({ id: 7, user: { login: by, type: by.endsWith("[bot]") ? "Bot" : "User" }, body: `<!-- pendulum:quota ${JSON.stringify({ harness: "claude", account: "claude-3", at: now, windows: { seven_day: { used: 0, resetsAt: now + H } } })} -->`, created_at: iso(now), updated_at: iso(now + (edited ? 60_000 : 0)) });
  assert.equal((await pick({ comments: [...comments, pasted("kirk")], now })).account, "claude-2");
  assert.equal((await pick({ comments: [...comments, pasted(BOT, true)], now })).account, "claude-2");
  assert.equal((await pick({ comments: [...comments, pasted(BOT)], now })).account, "claude-3", "Pendulum's own, as written: counted");
  // The stages wire it: a stage's quota reading goes through routeLimits at its end.
  for (const script of ["worker.mjs", "review.mjs"]) assert.match(readFileSync(join(import.meta.dirname, "..", "scripts", script), "utf8"), /if \(st\.limits && \(usage\.quota \|\| servedSilent\(usage\)\)\) await st\.limits\.reading\(usage\.quota \?\? \{ harness: inputs\.harness, silent: true \}, \{ warmUntil: usage\.cacheWarmUntil \?\? null \}\)/, script);
});

test("with the setting off, or one account, the account step is exactly today's: the default, and no holds read (#268)", async () => {
  setSelf(BOT);
  const held = [holdComment(1, { account: "claude", until: Date.now() + 2 * H, at: Date.now() })];
  for (const [auto, accounts] of [["", THREE], ["0", THREE], ["1", JSON.stringify({ claude: ["claude"], codex: ["codex-2", "codex-3"] })]]) {
    const r = await pick({ auto, accounts, comments: held });
    assert.deepEqual([r.account, r.r.why, r.r.auto, r.asked], ["claude", null, undefined, 0], `${auto} ${accounts}`);
  }
});

/** A UsageLimitReached as runHarness throws it: claude's five-hour limit, reset at `resetAt`. */
const limitError = (resetAt) => Object.assign(new Error("limit"), { code: USAGE_LIMIT, refusal: { harness: "claude", status: 429, type: "rate_limit", code: "usage_limit_reached", message: "m", resetAt, limitType: "five_hour" }, resetAt, since: Date.now() });
/** The usage-limit exit with `goOn` answering as routeLimits' limit would: its ends and Blocks. */
async function exitWith(e, goOn) {
  const ends = [];
  const blocks = [];
  await usageLimitExit(e, { local: false, records: [], finish: async (...a) => ends.push(a), block: async (...a) => blocks.push(a), goOn });
  return { ends, blocks };
}

test("a stage that meets its usage limit with another account free holds its own and goes on there, never Blocked: the work back to Queued, the review's label off until the dispatcher's tick (#268)", async () => {
  setSelf(BOT);
  const reset = Date.now() + 3 * H;
  const t = Date.now();
  const store = accountHolds();
  const until = store.limit({ harness: "claude", account: "claude", reset, now: t, window: "five_hour" });
  assert.equal(store.until("claude", t), reset, "held until its reset");
  const v = limitVerdict({ store, others: ["claude-2"], pinned: false, noReset: false, t, until, harness: "claude", account: "claude" });
  assert.match(v.move, /^Claude Code reached its usage limit on account `claude`, which is held until /);
  assert.equal(v.note, undefined);
  // Where the work goes back to: Queued, or In review with an open PR that is no draft.
  assert.equal(waitBack(null), "Queued");
  assert.equal(waitBack({ state: "open", draft: false }), "In review");
  assert.equal(waitBack({ state: "open", draft: true }), "Queued");
  assert.equal(waitBack({ state: "closed", draft: false }), "Queued");
  const { ends, blocks } = await exitWith(limitError(reset), async () => ({ goOn: `${v.move}; back to Queued, to go on on another account` }));
  assert.deepEqual(blocks, [], "no Block");
  assert.equal(ends[0][0], "waiting");
  assert.equal(ends[0][3].reset, iso(reset));
  // The spend line counts it as a usage-limit pause of its account, as a local pause is.
  assert.equal(stageSpendLine({ usd: 0.5, exit: "waiting", usageLimit: ends[0][3] }).parts.limitPaused, true);
  // A review's wait record: the dispatcher's tick puts the label back once one account label is left, a stale one goes.
  const wait = accountWaitOf([{ id: 77, user: { login: BOT, type: "Bot" }, body: `${accountWaitMark(8)}\nPendulum: x`, created_at: iso(t) }], 8);
  assert.deepEqual(wait, { id: 77, at: iso(t) });
  assert.equal(accountWaitVerdict({ wait, labels: ["pendulum:objective", "pendulum:in-review"], labelledAt: iso(t - H) }), "resume");
  assert.equal(accountWaitVerdict({ wait, labels: ["pendulum:objective"], labelledAt: iso(t + H) }), "stale");
});

test("with every other account held, a usage limit Blocks provider-quota naming the reset, as today, and the others' first; a hold that cannot be written Blocks as with the setting off (#268)", async () => {
  setSelf(BOT);
  const env = { PENDULUM_ACCOUNTS: TWO, PENDULUM_AUTO_ACCOUNT: "1" };
  const reset = Date.now() + 3 * H;
  const other = Date.now() + 90 * 60_000;
  const t = Date.now();
  const store = await storeOf([holdComment(1, { account: "claude-2", until: other, at: t - 60_000 })], t);
  const until = store.limit({ harness: "claude", account: "claude", reset, now: t });
  const v = limitVerdict({ store, others: ["claude-2"], pinned: false, noReset: false, t, until, harness: "claude", account: "claude" });
  assert.equal(v.move, undefined);
  const { ends, blocks } = await exitWith(limitError(reset), async () => ({ note: v.note }));
  assert.equal(ends[0][0], "blocked");
  assert.equal(blocks[0][1], "provider-quota");
  assert.match(blocks[0][0], new RegExp(`which resets at ${whenText(reset)}.* Every other Claude Code account this repository declares is held too, the first until ${whenText(other)}\\.$`));
  // Of several held, the first to end is named.
  const later = Date.now() + 5 * H;
  const three = await storeOf([holdComment(1, { account: "claude-2", until: other, at: t - 60_000 }), holdComment(2, { account: "claude-3", until: later, at: t - 60_000 })], t);
  assert.match(limitVerdict({ store: three, others: ["claude-3", "claude-2"], pinned: false, noReset: false, t, until, harness: "claude", account: "claude" }).note, new RegExp(`the first until ${whenText(other)}\\.$`));
  // The holds unwritable (GitHub refuses): the Block as with the setting off.
  const refused = await exitWith(limitError(reset), async () => Promise.reject(Object.assign(new Error("HTTP 403"), { status: 403 })));
  assert.equal(refused.blocks[0][1], "provider-quota");
  assert.doesNotMatch(refused.blocks[0][0], /Every other/);
  // Off, or one account, or a stage on no declared account: no handling at all.
  assert.equal(routeLimits({ repo: REPO, issue: 8, stage: "work", harness: "claude", account: "claude", env: { PENDULUM_ACCOUNTS: TWO }, opts: {} }), null);
  assert.equal(routeLimits({ repo: REPO, issue: 8, stage: "work", harness: "claude", account: "claude", env: { PENDULUM_ACCOUNTS: JSON.stringify({ claude: ["claude"] }), PENDULUM_AUTO_ACCOUNT: "1" }, opts: {} }), null);
  assert.equal(routeLimits({ repo: REPO, issue: 8, stage: "work", harness: "claude", account: "claude-9", env, opts: {} }), null);
});

test("a pinned stage never moves off its account: its limit is held for others, but it waits in place or Blocks as today; it learns it is pinned from its account check (#268)", async () => {
  setSelf(BOT);
  const env = { PENDULUM_ACCOUNTS: TWO, PENDULUM_AUTO_ACCOUNT: "1" };
  const t = Date.now();
  const store = accountHolds();
  const until = store.limit({ harness: "claude", account: "claude-2", reset: t + 3 * H, now: t });
  assert.deepEqual(limitVerdict({ store, others: ["claude"], pinned: true, noReset: false, t, until, harness: "claude", account: "claude-2" }), {}, "claude is free, but a pinned stage is not sent on");
  // A pinned stage waits out a limit in place: routeLimits' elsewhere answers no before any holds read.
  assert.match(readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "route-holds.mjs"), "utf8"), /async elsewhere\(r\) \{\n\s+if \(pinned\) return false;/);
  const { ends, blocks } = await exitWith(limitError(t + 3 * H), async () => ({}));
  assert.equal(ends[0][0], "blocked");
  assert.equal(blocks[0][1], "provider-quota");
  assert.doesNotMatch(blocks[0][0], /Every other/);
  // A label (or a standing pin) is a pin, the step's pick is not.
  const check = (labels, prepared) => routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels, env: { ...env, PENDULUM_STAGE_ACCOUNT: prepared }, opts: {}, gh: gh(labels) });
  assert.equal((await check(["pendulum:objective", "pendulum:account:claude-2"], "claude-2")).pinned, true);
  assert.equal((await check(["pendulum:objective"], "claude-2")).pinned, false);
});

test("records are append-only: an edited one holds nothing and its writer deletes it; a writer finds an issue whose label was taken off and puts it back (#268)", async () => {
  setSelf(BOT);
  const now = Date.now();
  const c = holdComment(1, { account: "claude", until: now + H, at: now - 60_000 });
  assert.equal((await storeOf([c], now)).until("claude", now), now + H);
  // Someone who can edit comments lengthens it: it no longer counts at all, and the next writer deletes it.
  const edited = { ...c, body: c.body.replace(String(now + H), String(now + 99 * H)), updated_at: iso(now) };
  const r = await recordsOf([edited], { now, canPush });
  assert.deepEqual([r.records, r.forgotten], [[], [1]]);
  // The label off: the writer (finding it by creator) keeps it as its record and puts the label back.
  assert.deepEqual(writerChoice([holdsIssue({ labels: [] })], { actions: true, now }), { record: 50, strays: [], relabel: true });
  assert.deepEqual(writerChoice([holdsIssue()], { actions: true, now }), { record: 50, strays: [], relabel: false });
  assert.deepEqual(writerChoice([], { actions: true, now }), { record: null, strays: [], relabel: false }, "none: the writer opens one");
});

test("first-limit races: of two locked holds issues the writer uses the oldest and retires the other; an unlocked stray Pendulum made is retired, one still being opened is not (#268)", () => {
  const now = Date.now();
  const mine = [holdsIssue({ labels: [] }), holdsIssue({ number: 55, locked: false }), holdsIssue({ number: 58, locked: false, created_at: iso(now - 60_000) }), holdsIssue({ number: 60 })];
  assert.deepEqual(writerChoice(mine, { actions: true, now }), { record: 50, strays: [55, 60], relabel: true });
  // This job's own issue, opened after another job's older one: it writes to the older and retires its own.
  assert.deepEqual(writerChoice([holdsIssue(), holdsIssue({ number: 101, created_at: iso(now - 11 * 60_000) })], { actions: true, now }), { record: 50, strays: [101], relabel: false });
  // On Actions an unlocked one is never the record, however old: the locked one is, and the unlocked stray is retired.
  assert.deepEqual(writerChoice([holdsIssue({ number: 55, locked: false }), holdsIssue({ number: 60 })], { actions: true, now }), { record: 60, strays: [55], relabel: false });
  // An unlocked one just past OPENING_MS is a stray; one just within it is still being opened.
  assert.deepEqual(writerChoice([holdsIssue(), holdsIssue({ number: 61, locked: false, created_at: iso(now - OPENING_MS - 1) }), holdsIssue({ number: 62, locked: false, created_at: iso(now - OPENING_MS + 1000) })], { actions: true, now }).strays, [61]);
  // Off Actions, an unlocked one may be the record.
  assert.equal(writerChoice([holdsIssue({ locked: false, created_at: iso(now) })], { actions: false, now }).record, 50);
});

test("doctor names more than one holds issue, or an unlocked one, with the setting on; nothing with it off (#268)", async () => {
  const { holdsIssueChecks } = await import("../scripts/doctor.mjs");
  assert.deepEqual(await holdsIssueChecks({ repo: REPO, opts: {}, accounts: TWO, auto: "", self: BOT }), [], "off: no read, no row");
  assert.match(holdsIssueVerdict([], { self: BOT })[0].detail, /no holds issue yet/);
  assert.deepEqual(holdsIssueVerdict([holdsIssue()], { self: BOT }).map((c) => c.status), ["PASS"]);
  assert.match(holdsIssueVerdict([holdsIssue({ user: { login: "kirk", type: "User" } })], { self: BOT })[0].detail, /no holds issue yet/, "another login's");
  assert.deepEqual(holdsIssueVerdict([holdsIssue()]).map((c) => c.status), ["PASS"], "no self known: any App's");
  const two = holdsIssueVerdict([holdsIssue(), holdsIssue({ number: 60 })], { self: BOT });
  assert.deepEqual(two.map((c) => c.status), ["WARN"]);
  assert.match(two[0].detail, /2 holds issues \(#50, #60\): only the oldest locked one is read/);
  const open = holdsIssueVerdict([holdsIssue({ locked: false })], { self: BOT });
  assert.match(open[0].detail, /#50 is not locked, so on GitHub Actions its holds count for nothing/);
  assert.match(open[0].fix, /gh issue lock 50/);
});

test("a kept pin on the default account is a pin: a removal by someone who cannot push leaves it, and a limit with another account free does not move the stage (#268)", async () => {
  setSelf(BOT);
  const env = { PENDULUM_ACCOUNTS: TWO, PENDULUM_AUTO_ACCOUNT: "1", PENDULUM_STAGE_ACCOUNT: "claude" };
  // kirk (who can push) pinned `claude`, the first declared account; a triage user took the label off.
  const events = [
    { event: "labeled", label: { name: "pendulum:account:claude" }, created_at: "2026-11-15T01:00:00Z", actor: KIRK },
    { event: "unlabeled", label: { name: "pendulum:account:claude" }, created_at: "2026-11-15T02:00:00Z", actor: { login: "triager", type: "User", id: 9 } },
  ];
  const labels = ["pendulum:objective", "pendulum:running"];
  const c = await routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels, env, opts: {}, gh: gh(labels, events) });
  assert.deepEqual(c, { account: "claude", note: "", pinned: true }, "the timeline is read with automatic choice on, though the step prepared the default");
  const t = Date.now();
  const store = accountHolds();
  const until = store.limit({ harness: "claude", account: "claude", reset: t + 3 * H, now: t });
  assert.deepEqual(limitVerdict({ store, others: ["claude-2"], pinned: c.pinned, noReset: false, t, until, harness: "claude", account: "claude" }), {}, "claude-2 is free, but the pin keeps the stage here");
  // No pin anywhere: the step's pick of the default is no pin.
  assert.equal((await routeAccountCheck({ repo: REPO, issue: 8, harness: "claude", labels: ["pendulum:objective"], env, opts: {}, gh: gh(["pendulum:objective"]) })).pinned, false);
});

// #332: a usage limit or quota with no reset reported, with automatic choice on and no pin, moves the Objective too.
const COPILOTS = JSON.stringify({ copilot: ["copilot", "copilot-2"] });
const quotaError = (harness = "copilot") => Object.assign(new Error("quota"), { code: USAGE_LIMIT, refusal: { harness, status: 402, type: "quota", code: "quota_exceeded", message: "m" }, resetAt: null, since: Date.now() });

test("a Copilot quota with no reset reported, another account free, goes on there, never Blocked: the guess is written and the next account step passes the account over (#332)", async () => {
  setSelf(BOT);
  const t = Date.now();
  let made;
  const store = accountHolds({ onPut: (r) => (made = r) });
  const until = store.spent({ harness: "copilot", account: "copilot", now: t });
  assert.equal(store.until("copilot", t), null, "a guess, no hold");
  assert.ok(store.avoidUntil("copilot", t) >= t + H, "passed over for an hour");
  const v = limitVerdict({ store, others: ["copilot-2"], pinned: false, noReset: true, t, until, harness: "copilot", account: "copilot" });
  assert.match(v.move, /^Copilot reached its usage limit or quota on account `copilot` with no reset reported, so automatic account choice passes it over until about \w{3} \d{1,2}, \d{1,2}:\d\d:\d\d [AP]M \S+$/);
  const { ends } = await exitWith(quotaError(), async () => ({ goOn: `${v.move}; back to Queued, to go on on another account` }));
  assert.equal(ends[0][0], "waiting");
  assert.deepEqual([ends[0][3].reset, ends[0][3].noReset], [null, true]);
  // Every other one held too: the Block names each one's hold, a guess as passed over.
  const both = accountHolds({ seed: [made] });
  const u2 = both.spent({ harness: "copilot", account: "copilot-2", now: t });
  assert.match(limitVerdict({ store: both, others: ["copilot"], pinned: false, noReset: true, t, until: u2, harness: "copilot", account: "copilot-2" }).note, /^Every other Copilot account this repository declares is held too: `copilot` passed over until about .* \(no reset reported\)\.$/);
  // Objective #8's turn is copilot; its guess passes it over, so the next stage's account step starts it on copilot-2.
  assert.equal(routeTurn(8, 2), 0);
  const r = await pick({ comments: [holdComment(1, made)], accounts: COPILOTS, harness: "copilot", now: t });
  assert.equal(r.account, "copilot-2");
  assert.match(r.log, /copilot held until/);
});

test("#376: a person who can push releases an account's holds on GitHub: their release record ends its hold, guess and back-off count for the next job; one by anyone else, or edited, ends nothing", async () => {
  setSelf(BOT);
  const now = Date.now();
  const t0 = now - 3 * H;
  const records = [
    holdComment(1, { account: "claude-2", until: now + 20 * H, at: t0, window: "seven_day" }),
    holdComment(2, { account: "claude-2", until: now - H + 2 * 60_000, at: now - H, streak: 2 }),
    holdComment(3, { account: "claude-3", until: now + H, at: now - 60_000, guess: true, streak: 1 }),
    holdComment(4, { account: "claude", until: now + 2 * H, at: now - 60_000 }),
  ];
  // The person's view, with no knowledge of the App's login: the App's records on its locked issue.
  const { issues, own } = personIssues([holdsIssue({ number: 60 }), holdsIssue(), holdsIssue({ number: 70, locked: false }), holdsIssue({ number: 80, user: { login: "kirk", type: "User" } })]);
  assert.deepEqual(issues.map((i) => i.number), [50, 60]);
  assert.throws(() => personIssues([holdsIssue(), holdsIssue({ number: 60, user: { login: "other[bot]", type: "Bot" } })]), /more than one App opened a holds issue \(#50 by pendulum-test\[bot\], #60 by other\[bot\]\)/);
  setSelf(null);
  const view = await storeOf(records, now, own);
  setSelf(BOT);
  assert.deepEqual(view.list(now).map((h) => [h.account, h.streak]), [["claude", 0], ["claude-2", 2], ["claude-3", 0]]);
  // A name nothing holds: refused, nothing written.
  assert.equal(releaseVerdict(view.list(now), "claude-9"), null);
  assert.equal(releaseVerdict(view.list(now), "claude-2").account, "claude-2");
  assert.equal(releaseVerdict(view.list(now).filter((h) => h.account !== "claude"), "claude"), null, "claude ends no hold of claude-2's");
  const release = (id, login, at, more = {}) => ({ id, user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" }, body: `${releaseLine(more.account ?? "claude-2")}\nx`, created_at: iso(at), updated_at: iso(at), ...more.c });
  // A stranger's release (the issue unlocked meanwhile, say): ends nothing.
  assert.equal((await storeOf([...records, release(70, "stranger", now - 1000, { c: { author_association: "CONTRIBUTOR" } })], now)).until("claude-2", now), now + 20 * H);
  // kirk can push: his release ends claude-2's hold and back-off count, and leaves the others.
  const posted = release(71, "kirk", now, { c: { author_association: "COLLABORATOR" } });
  const later = now + 1000;
  const read = await recordsOf([...records, posted], { now: later, canPush });
  const store = accountHolds({ seed: [...read.records, ...read.releases] });
  assert.equal(store.avoidUntil("claude-2", later), null);
  assert.equal(store.until("claude", later), now + 2 * H);
  assert.equal(store.avoidUntil("claude-3", later), now + H);
  // The next limit on it counts from one: a refusal past its reset is held the first back-off step.
  assert.equal(store.limit({ harness: "claude", account: "claude-2", reset: later - 60_000, now: later }), later + 2 * 60_000);
  // Kept as long as a record it ends could be (nine days), then deleted by the next writer.
  assert.ok(!(await recordsOf([posted], { now: later + 8 * 24 * H, canPush })).forgotten.includes(71), "eight days on: kept");
  assert.ok((await recordsOf([posted], { now: later + 10 * 24 * H, canPush })).forgotten.includes(71), "ten days on: deleted");
  // Edited since written, a release counts for nothing; one by a person without association but with write
  // permission counts.
  const hold = holdComment(1, { account: "claude", until: now + 2 * H, at: now - 60_000 });
  const by = (c, t = later) => storeOf([hold, c], t);
  const edited = release(72, "kirk", now, { account: "claude", c: { updated_at: iso(later), author_association: "COLLABORATOR" } });
  assert.equal((await by(edited)).until("claude", later), now + 2 * H, "an edited release ends nothing");
  const noAssoc = release(73, "kirk", now, { account: "claude", c: { author_association: "NONE" } });
  assert.equal((await by(noAssoc)).until("claude", later), null, "kirk's permission is write: it counts");
  assert.equal((await by({ ...noAssoc, user: { login: "reader", type: "User" } })).until("claude", later), now + 2 * H, "read permission: it does not");
  // An App's comment (another App, or the workflow's token) is no release, whatever its association.
  assert.equal((await by({ ...noAssoc, user: { login: "github-actions[bot]", type: "Bot" }, author_association: "MEMBER" })).until("claude", later), now + 2 * H, "a Bot's release ends nothing");
  assert.equal((await by({ ...noAssoc, user: { login: BOT, type: "Bot" } })).until("claude", later), now + 2 * H, "nor Pendulum's own App's");
  // Held to the reader's clock as a hold record is: a release dated after the reader's now ends nothing until then.
  const ahead = { ...noAssoc, created_at: iso(later + 60_000), updated_at: iso(later + 60_000) };
  assert.equal((await by(ahead)).until("claude", later), now + 2 * H, "dated after now: nothing yet");
  assert.equal((await by(ahead, later + 2 * 60_000)).until("claude", later + 2 * 60_000), null, "once its time comes, it counts");
});
