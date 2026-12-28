import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { REBASE_LIMIT, marker, noteLine, ontoRecord, setSelf, staleDecision } from "../scripts/lib/logic.mjs";
import { rebaseBlock, rebaseSeen, recordsBody } from "../scripts/lib/session.mjs";
import { sendBacksOf } from "../scripts/lib/updates.mjs";
import { sendBackStep } from "../scripts/dispatch.mjs";
import { inOrder, refusal, stepsOf } from "./fixtures/steps.mjs";

// #243: three to five Objectives run at once on shared files; their PRs merge minutes apart. One In-review PR conflicts
// each time a sibling merges. The dispatcher counts its send-backs from the PR's comments (session.mjs rebaseSeen, the
// steps of rebaseMarkers), driven here with GitHub's answers as plain values: Objective #7, PR #12.

const SELF = "pendulum-app[bot]";
const sha = (c) => c.repeat(40);
const HOUR = 3600_000;
const NOW = Date.parse("2026-12-01T12:00:00Z");
const ago = (ms) => new Date(NOW - ms).toISOString();
setSelf(SELF);

const pr = (head, state = "dirty") => ({ number: 12, head: { sha: sha(head), ref: "pendulum/7" }, base: { ref: "main" }, mergeable_state: state });
const own = (body, at = ago(HOUR)) => ({ user: { login: SELF, type: "Bot" }, body, created_at: at });
/** The send-back's notice that saw head `h` (the dispatcher's marker), and the worker's record of its rebase onto `base`. */
const notice = (h, at) => own(`${marker(7, "rebase", sha(h))}\nPendulum: the branch conflicts`, at);
const onto = (from, base, files, at) => own(ontoRecord(7, { from: sha(from), base: sha(base), files }), at);

/** rebaseSeen on PR `p` at NOW, its reads answered from `a` (by step: since, self, comments, tip). */
const seen = (p, a) => stepsOf(rebaseSeen({ issue: 7, pr: p }, NOW), inOrder(Object.fromEntries(Object.entries({ since: ago(30 * HOUR), self: SELF, ...a }).map(([k, v]) => [k, [v]])), (s) => s.read));
const reads = (r) => r.asked.map((s) => s.read);

test("#243: the same conflict back on the same base after the worker's resolution Blocks, naming the files, as the work's", async () => {
  // The worker rebased head 0 onto d, conflicting in two files, and pushed head 1; the PR still conflicts.
  const comments = [notice("0"), onto("0", "d", ["docs/decisions.md", "src/commands/run.ts"])];
  const r = await seen(pr("1"), { comments, tip: { head: sha("d") } });
  assert.deepEqual(r.asked.at(-1), { read: "tip", branch: "main" });
  assert.equal(r.value.stuck?.base, sha("d"), "nothing merged since: the base the rebase resolved");
  const why = staleDecision({ pr: pr("1"), rebases: r.value.recent, stuck: r.value.stuck });
  assert.equal(why, "stuck", "no third pass on the same conflict");
  const block = rebaseBlock({ issue: 7, pr: pr("1"), why, record: r.value.stuck, since: r.value.since, stage: "dispatch" });
  assert.match(block.reason, /rebasing makes no progress: the branch still conflicts with `main` at ddddddd/);
  assert.match(block.reason, /`docs\/decisions\.md`, `src\/commands\/run\.ts`/);
  assert.equal(block.cause, "work");

  // A sibling merging meanwhile is a new base instead: sent back again.
  const v = await seen(pr("1"), { comments, tip: { head: sha("e") } });
  assert.equal(v.value.stuck, null);
  assert.equal(staleDecision({ pr: pr("1"), rebases: v.value.recent, stuck: v.value.stuck }), "rebase");
  // The branch unreadable: no stuck base, so the send-back goes ahead (the worker Blocks what it cannot resolve).
  const u = await seen(pr("1"), { comments, tip: refusal(502) });
  assert.equal(u.value.stuck, null);
  assert.equal(u.value.unread, undefined);
  // The branch is read only for a PR that needs a rebase, and only with a record of one.
  assert.deepEqual(reads(await seen(pr("1", "clean"), { comments })), ["since", "self", "comments"]);
  assert.deepEqual(reads(await seen(pr("1"), { comments: [notice("0")] })), ["since", "self", "comments"]);
  assert.equal((await seen(pr("1", "behind"), { comments, tip: { head: sha("d") } })).value.stuck?.base, sha("d"));
  // The record of the head now is no pass that pushed: no stuck base from it.
  assert.equal((await seen(pr("0"), { comments })).value.record, null);
});

test(`#243: the bound: ${REBASE_LIMIT} rebases in 24 h, then the next conflict Blocks; older rebases do not count`, async () => {
  // Each send-back saw a head its worker then pushed past; the last one names the head now (no push yet).
  const pushed = Array.from({ length: REBASE_LIMIT }, (_, n) => notice(String(n), ago((REBASE_LIMIT - n) * HOUR)));
  const r = await seen(pr("9"), { comments: [...pushed, onto("4", "e", ["docs/decisions.md"])], tip: { head: sha("f") } });
  assert.deepEqual([r.value.recent, r.value.effective, r.value.already], [REBASE_LIMIT, REBASE_LIMIT, false]);
  const why = staleDecision({ pr: pr("9"), rebases: r.value.recent, stuck: r.value.stuck });
  assert.equal(why, "limit", `no rebase ${REBASE_LIMIT + 1}`);
  const block = rebaseBlock({ issue: 7, pr: pr("9"), why, record: r.value.record, stage: "dispatch" });
  assert.match(block.reason, new RegExp(`the branch was rebased ${REBASE_LIMIT} times in 24 h as other PRs merged.*last conflict: \`docs/decisions\\.md\`.*blocked_by`));
  assert.equal(block.cause, "work");
  assert.equal(staleDecision({ pr: pr("9"), rebases: REBASE_LIMIT - 1 }), "rebase");

  // The same history a day old: the window has passed, so it goes back again.
  const old = pushed.map((c) => ({ ...c, created_at: ago(25 * HOUR) }));
  const v = await seen(pr("9"), { since: null, comments: old });
  assert.deepEqual([v.value.recent, v.value.effective], [0, REBASE_LIMIT]);
  // A marker naming the head now is a send-back whose worker never pushed: no rebase toward the bound, no second notice.
  const w = await seen(pr("4"), { comments: pushed });
  assert.deepEqual([w.value.recent, w.value.effective, w.value.already], [REBASE_LIMIT - 1, REBASE_LIMIT - 1, true]);
  // A human recovery starts the count over: what came before it is not counted.
  const x = await seen(pr("9"), { since: ago(2 * HOUR + 1), comments: pushed });
  assert.deepEqual([x.value.recent, x.value.effective], [2, 2]);
});

test("#243: send-backs that cannot be counted (the issue's timeline unread) hold the PR this tick, never counting old markers as new", async () => {
  const comments = Array.from({ length: REBASE_LIMIT }, (_, n) => notice(String(n)));
  // The recovery time unread: nothing else is read, and the count is unknown.
  const r = await seen(pr("9"), { since: refusal(502), comments });
  assert.deepEqual(reads(r), ["since"]);
  assert.equal(r.value.unread, true);
  assert.equal(r.value.recent, 0);
  // Pendulum's own login unknown, or the comments unread: the same.
  const s = await seen(pr("9"), { self: null, comments });
  assert.deepEqual([reads(s), s.value.unread], [["since", "self"], true]);
  assert.equal((await seen(pr("9"), { comments: refusal(500) })).value.unread, true);
  // No PR: the recovery time only.
  const n = await stepsOf(rebaseSeen({ issue: 7, pr: null }, NOW), inOrder({ since: ago(HOUR) }, (q) => q.read));
  assert.deepEqual([reads(n), n.value.since, n.value.unread], [["since"], ago(HOUR), undefined]);

  // The dispatcher holds such a PR this tick: no update, send-back or Block, and the next tick reads it again.
  for (const decision of ["rebase", "limit", "stuck", "update"]) assert.equal(sendBackStep({ decision, unread: true }), "retry", decision);
  assert.equal(sendBackStep({ decision: "ignore", unread: true }), null);
  assert.equal(sendBackStep({ decision: "limit", unread: false }), null);
  // Two account labels on the routes: no rebase goes to a worker, but a Block or an update is no stage and goes ahead.
  assert.equal(sendBackStep({ decision: "rebase", unread: false, twoAccounts: true }), "accounts");
  assert.equal(sendBackStep({ decision: "limit", unread: false, twoAccounts: true }), null);
});

test("#243: only Pendulum's own markers and records count: a writer's pasted ones are neither rebases toward the bound nor a stuck base", async () => {
  const writer = (c) => ({ ...c, user: { login: "maintainer", type: "User" } });
  const comments = [...Array.from({ length: REBASE_LIMIT }, (_, n) => writer(notice(String(n + 1)))), writer(onto("9", "d", ["x"]))];
  const r = await seen(pr("0"), { comments });
  assert.deepEqual(reads(r), ["since", "self", "comments"], "no record of Pendulum's: the branch is not read");
  assert.deepEqual([r.value.recent, r.value.effective, r.value.record, r.value.stuck], [0, 0, null, null]);
  assert.equal(staleDecision({ pr: pr("0"), rebases: r.value.recent, stuck: r.value.stuck }), "rebase");
});

test("send-backs and conflicts kept in the one records comment count each by its own time, whenever that comment was made or edited, and beside the comments older ones left", async () => {
  const at = (h) => ago(h * HOUR);
  const line = (h, when) => noteLine(marker(7, "rebase", sha(h)), { at: when, n: 1, limit: REBASE_LIMIT, on: "conflict" }, "sent back");
  const conflict = ontoRecord(7, { from: sha("2"), base: sha("d"), files: ["a\n<!-- pendulum:7:mergeable:x -->.md"], at: at(2) });
  const lines = [line("1", at(26)), line("2", at(3)), conflict, line("3", at(1))];
  const body = lines.reduce((b, l) => recordsBody(b, 7, l), null);
  assert.deepEqual(body.split("\n").slice(1), lines, "a line each, whatever a file is called");
  const kept = own(body, at(26));
  const r = await seen(pr("3"), { since: null, comments: [notice("0", at(4)), kept], tip: { head: sha("d") } });
  assert.deepEqual([r.value.effective, r.value.recent, r.value.already, r.value.stuck?.base], [3, 2, true, sha("d")]);
  const late = await seen(pr("3"), { since: null, comments: [kept, onto("1", "e", ["b.md"], at(5))], tip: { head: sha("d") } });
  assert.equal(late.value.stuck?.base, sha("d"), "the newest conflict, though the comment that holds it was posted first");
  assert.equal((await seen(pr("3"), { since: at(3.5), comments: [notice("0", at(4)), kept], tip: { head: sha("d") } })).value.effective, 1, "only those since a recovery");
  assert.deepEqual(sendBacksOf([kept], 7, () => true).map((s) => [s.at, s.from]), [["1", 26], ["2", 3], ["3", 1]].map(([h, t]) => [at(t), sha(h)]));
});
