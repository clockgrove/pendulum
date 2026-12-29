import "./temp.mjs";
// attentionOf (lib/attention.mjs): an Objective nothing on any route takes on, decided on the facts reconcile reads and
// its own decision, with record times compared only with each other. The facts are built the way a pass reads them,
// from comments given as plain values (the lease, the exit records, the stage card), through reconcile's factsOf.
import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionAnchor, attentionOf, attentionText, draftedOf } from "../scripts/lib/attention.mjs";
import { LEASE_MS, exitRecordedIn, exitsBody, factsOf, leaseBody, reconcile, stageCardOf } from "../scripts/lib/reconcile.mjs";
import { setPendulumApp, setSelf, spendMarker } from "../scripts/lib/logic.mjs";
import { endLease } from "../scripts/lib/act.mjs";
import { stintUnended } from "../scripts/dispatch.mjs";
import { renderStatus, statusReads } from "../scripts/lib/status.mjs";
import { haltNext } from "../scripts/lib/stop-restart.mjs";
import { localServeChecks } from "../scripts/doctor.mjs";
import { driveWith } from "./fixtures/report-read.mjs";
import { ledgerLine } from "../scripts/lib/ledger.mjs";

setSelf("pendulum[bot]");
const N = 42;
const REPO = "acme/widgets";
const T = Date.parse("2026-12-15T09:00:00Z");
const at = (min) => new Date(T + min * 60_000).toISOString();
const bot = { login: "pendulum[bot]", type: "Bot" };
let ids = 100;
const comment = (body, created, updated = created) => ({ id: (ids += 1), body, user: bot, created_at: created, updated_at: updated, html_url: `https://github.com/${REPO}/issues/${N}#issuecomment-${ids}` });
const leaseC = ({ holder = "run:7", route = "actions", action = "review", since = at(0), renewed = at(0) } = {}) => comment(leaseBody(N, { holder, route, action, since, renewed: Date.parse(renewed) }), since, renewed);
/** The exit records' comment: its newest record's time is the comment's last write, as GitHub gives it. */
const exitsC = (records) => comment(exitsBody(N, records, { env: {} }), records[0].at, records.at(-1).at);
/** A stage card: running (no final spend line) or ended on `exit`. */
const card = (stage, created, exit = null) => comment(`<!-- pendulum:${N}:progress:${stage}:${created} -->\nPendulum: ${stage}\n${spendMarker(1.5, exit ? { exit } : { running: true })}`, created);
const openPr = (more = {}) => ({ number: 77, state: "open", draft: false, head: { sha: "a".repeat(40) }, mergeable_state: "clean", labels: [], ...more });
const issue = (labels = ["pendulum:objective", "pendulum:in-review"]) => ({ number: N, state: "open", labels: labels.map((name) => ({ name })) });
/** The facts a pass reads at `now` (minutes after T), and reconcile's decision on them, as a status or wait reader (no lease of its own). */
const read = (comments, { pr = openPr(), now = 0, drafted = undefined, holder = null } = {}) => {
  const facts = { ...factsOf({ issue: issue(), comments, pr, now: T + now * 60_000, maxParts: 6, holder }), ledger: LEDGER, progress: stageCardOf(comments, N), ...(drafted !== undefined ? { drafted } : {}) };
  return { facts, decision: reconcile(facts) };
};
const attention = (comments, opts) => {
  const { facts, decision } = read(comments, opts);
  return attentionOf(facts, decision, { repo: REPO });
};
/** A plan ledger with one item the PR delivers (ledger.mjs), so a reviewed PR is one reconcile merges. */
const LEDGER = { items: [{ id: "1", text: "item 1", acceptance: ["1"] }], revisions: [], proofs: [{ entry: "1", by: "diff" }] };
const delivered = { kind: "delivered", stage: "work", at: at(0), pr: 77 };

test("a long live stage is never a stall: a 28-minute review whose lease renews, whatever its labels or PR show", () => {
  // The review began at 0 and renews its lease every five minutes; the card's last line is old; the PR's review label
  // came off at its start, so with no lease reconcile would merge. Read at each minute up to three hours: never a stall.
  for (const now of [5, 12, 28, 29, 61, 180]) {
    const renewed = at(now - ((now % 5) || 5) + 0.5);
    const comments = [exitsC([delivered]), card("work", at(-30), "delivered"), card("review", at(1)), leaseC({ since: at(0.5), renewed })];
    const { facts, decision } = read(comments, { now });
    assert.equal(facts.lease.live, true, `live at ${now} min`);
    assert.equal(attentionOf(facts, decision, { repo: REPO }), null, `a renewing lease at ${now} min`);
    // Whatever decision a timer or a label change would read beside it: the live lease alone rules it out.
    for (const d of [{ state: "In review", action: "merge" }, { state: "In review", action: "wait", event: "ready" }, { state: "In review", action: "wait", event: "pr" }, { state: "Blocked", action: "nothing" }, { state: "Running", action: "wait", event: "local-pause", lost: true, until: T }]) {
      assert.equal(attentionOf({ ...facts, drafted: { at: at(now), own: true } }, d, { repo: REPO }), null, `${d.action}/${d.event ?? ""} under a live lease at ${now} min`);
    }
  }
  // The same review once its lease has expired with no exit record is the lost-stage rule's (relaunch or Block), not told here.
  const lost = read([exitsC([delivered]), card("review", at(1)), leaseC({ since: at(0.5), renewed: at(1) })], { now: 1 + LEASE_MS / 60_000 + 1 });
  assert.equal(lost.decision.lost, true);
  assert.equal(attentionOf(lost.facts, lost.decision, { repo: REPO }), null);
});

test("exit-missing: a stage card newer than the newest exit record, with no record of its own and no lease, while reconcile only waits", () => {
  // The review ended `waiting` on its card, but its record never landed and its lease is gone: reconcile would merge.
  const a = attention([exitsC([delivered]), card("review", at(2), "waiting")], { now: 40 });
  assert.equal(a.kind, "exit-missing");
  assert.equal(a.since, at(2));
  assert.equal(a.command, `pendulum resume ${N} --repo ${REPO}`);
  assert.equal(a.until, null);
  assert.equal(attentionText(N, a), `#${N} needs attention: ${a.reason}. Run: pendulum resume ${N} --repo ${REPO}`);
  assert.equal(attentionAnchor(N, a), `${N}:exit-missing:${Date.parse(at(2)) / 1000}`);
  // Its record there: nothing to tell.
  assert.equal(attention([exitsC([delivered, { kind: "waiting", stage: "review", at: at(9), pr: 77, event: "checks", on: "a" }]), card("review", at(2), "waiting")], { now: 40 }), null);
  // A card still running whose own stage wrote the newest record may have handed off on it (worker.mjs handedOn): not told.
  assert.equal(attention([exitsC([{ kind: "blocked", stage: "review", at: at(5), pr: 77, reason: "x" }]), card("review", at(6))], { now: 40 }), null);
  // A card that stopped reporting after another stage's record: told.
  assert.equal(attention([exitsC([delivered]), card("review", at(6))], { now: 40 })?.kind, "exit-missing");
  // A card that ended on no exit a stage records (it skipped): nothing to tell.
  assert.equal(attention([exitsC([delivered]), card("review", at(6), "skipped")], { now: 40 }), null);
  // A card older than the newest record: the record is the newer fact.
  assert.equal(attention([exitsC([{ ...delivered, stage: "review", at: at(10) }]), card("review", at(6), "waiting")], { now: 40 }), null);
  // A decision that starts something (the review label back on) needs no one.
  assert.equal(attention([exitsC([delivered]), card("review", at(6), "waiting")], { now: 40, pr: openPr({ labels: [{ name: "pendulum:review-trigger" }] }) }), null);
});

test("pr-closed and drafted-silently: reconcile waits on the PR, closed unmerged or made a draft by Pendulum with nothing recorded", () => {
  const closed = attention([exitsC([delivered])], { pr: openPr({ state: "closed", closed_at: at(3) }), now: 30 });
  assert.deepEqual([closed.kind, closed.since, closed.evidence.pr.number], ["pr-closed", at(3), 77]);
  const draft = openPr({ draft: true });
  // Made a draft through Pendulum's App: its own.
  const app = { performed_via_github_app: { id: 9, slug: "pendulum-app" }, actor: { login: "pendulum-app[bot]", type: "Bot" } };
  setPendulumApp(9);
  let own;
  try {
    own = draftedOf([{ event: "convert_to_draft", created_at: at(4), ...app }, { event: "labeled", created_at: at(5), ...app }]);
  } finally {
    setPendulumApp(null);
  }
  assert.deepEqual(own, { at: at(4), own: true, actor: "pendulum-app[bot]" });
  const silent = attention([exitsC([delivered])], { pr: draft, drafted: own, now: 30 });
  assert.deepEqual([silent.kind, silent.since], ["drafted-silently", at(4)]);
  // Made a draft by the running login: Pendulum's own only on a local Objective, where Pendulum writes as that login;
  // on any other route that login is a maintainer's, and the draft their hold.
  const byLogin = [{ event: "convert_to_draft", created_at: at(4), actor: { ...bot, type: "User" } }];
  assert.equal(draftedOf(byLogin).own, false);
  assert.equal(attention([exitsC([delivered])], { pr: draft, drafted: draftedOf(byLogin), now: 30 }), null);
  assert.equal(draftedOf(byLogin, { local: true }).own, true);
  const local = read([exitsC([delivered])], { pr: draft, drafted: draftedOf(byLogin, { local: true }), now: 30 });
  local.facts.issue = { ...local.facts.issue, local: true };
  assert.equal(attentionOf(local.facts, local.decision, { repo: REPO })?.kind, "drafted-silently");
  // On Actions Pendulum runs as its App, whose id no one told it: a draft by that bot is its own (#1706), another bot's is not.
  const byBot = (actor) => draftedOf([{ event: "convert_to_draft", created_at: at(4), performed_via_github_app: null, actor }]).own;
  assert.deepEqual([byBot(bot), byBot({ ...bot, login: "other[bot]" })], [true, false]);
  // A person made it a draft: their hold, not a stall.
  const person = draftedOf([{ event: "convert_to_draft", created_at: at(4), actor: { login: "kirk", type: "User" } }]);
  assert.equal(attention([exitsC([delivered])], { pr: draft, drafted: person, now: 30 }), null);
  // The draft read not made (no timeline read): nothing is told on a guess.
  assert.equal(attention([exitsC([delivered])], { pr: draft, now: 30 }), null);
});

test("loop-away: a local loop's lease expired with no exit record, waiting for that machine's serve, whose command it names", () => {
  const holder = "box:4242:abc123:mid:boot1";
  const comments = [exitsC([delivered]), card("review", at(1)), leaseC({ holder, route: "local", since: at(0.5), renewed: at(1) })];
  const a = attention(comments, { now: 30 });
  assert.deepEqual([a.kind, a.command, a.since, a.evidence.host], ["loop-away", "pendulum serve", at(1), "box"]);
  assert.equal(a.until, new Date(T + 60_000 + 24 * 3600_000).toISOString(), "when the claim pause Blocks it");
  assert.equal(attentionText(N, a), `#${N} needs attention: ${a.reason}. Run: pendulum serve on box`);
});

test("a person's stop, a restart, a closed issue or an unreadable lease tells nothing", () => {
  const comments = [exitsC([delivered]), card("review", at(2), "waiting")];
  const { facts, decision } = read(comments, { now: 40 });
  assert.equal(attentionOf(facts, decision)?.kind, "exit-missing");
  for (const more of [{ draft: true }, { restart: true }, { open: false }, { objective: false }]) assert.equal(attentionOf({ ...facts, issue: { ...facts.issue, ...more } }, decision), null, JSON.stringify(more));
  assert.equal(attentionOf({ ...facts, lease: { unread: true } }, decision), null);
});

test("a stage's exit reads back when a record of its kind, by it, is in its lease's stint, whatever follows (exitRecordedIn)", () => {
  const lease = leaseC({ since: at(5), renewed: at(9) });
  const waiting = { kind: "waiting", stage: "review", at: at(8), pr: 77 };
  const review = { kind: "waiting", stage: "review" };
  assert.equal(exitRecordedIn([exitsC([delivered, waiting]), lease], N, "run:7", review), true);
  assert.equal(exitRecordedIn([exitsC([delivered]), lease], N, "run:7", review), false, "its record never landed");
  assert.equal(exitRecordedIn([exitsC([{ ...waiting, at: at(2) }]), lease], N, "run:7", review), false, "an earlier stint's record of that kind");
  // A review that merged a split part writes `delivered`, then act writes `followed` after it: its own record still reads back.
  const merged = { kind: "delivered", stage: "review", at: at(7), pr: 77 };
  assert.equal(exitRecordedIn([exitsC([delivered, merged, { kind: "followed", stage: "act", at: at(8) }]), lease], N, "run:7", { kind: "delivered", stage: "review" }), true);
  // A record the stage writes under a step's name (an outage, a rebase) is its own; the other stage's is not.
  assert.equal(exitRecordedIn([exitsC([{ kind: "blocked", stage: "outage", at: at(7), reason: "x" }]), lease], N, "run:7", { kind: "blocked", stage: "review" }), true);
  assert.equal(exitRecordedIn([exitsC([{ ...delivered, at: at(6) }]), lease], N, "run:7", { kind: "delivered", stage: "review" }), false, "the work stage's record in the same stint");
  assert.equal(exitRecordedIn([exitsC([waiting])], N, "run:7", review), true, "its lease gone: the newest record of a stage not the other decides");
});

test("endLease releases a stage's lease only once its exit record reads back, reading once more first; else it keeps it", async () => {
  const who = { holder: "run:7:review:1", route: "actions" };
  const drive = async (answers, exit = { kind: "waiting", stage: "review" }) => {
    const reads = [];
    const released = [];
    const slept = [];
    const ended = await endLease(REPO, N, who, {}, { env: {}, exit, readBack: async (...a) => (reads.push(a), answers.shift()), release: async (...a) => released.push(a), sleep: async (ms) => slept.push(ms) });
    return { ended, reads: reads.length, released: released.length, slept: slept.length };
  };
  assert.deepEqual(await drive([true]), { ended: true, reads: 1, released: 1, slept: 0 });
  assert.deepEqual(await drive([false, true]), { ended: true, reads: 2, released: 1, slept: 1 }, "read once more after a pause");
  assert.deepEqual(await drive([false, false]), { ended: false, reads: 2, released: 0, slept: 1 }, "kept: it expires and the records decide");
  assert.deepEqual(await drive([], null), { ended: true, reads: 0, released: 1, slept: 0 }, "no exit to read back");
  // A local stage under its loop's lease releases nothing of its own.
  assert.equal(await endLease(REPO, N, { ...who, route: "local" }, {}, { env: { PENDULUM_LEASE_HOLDER: "loop" }, release: async () => assert.fail("released") }), false);
  // Its pendulum:active label (#1709) comes off while the lease is still its own, a lease its loop holds included.
  const order = [];
  const io = { off: async () => order.push("off"), release: async () => order.push("release") };
  await endLease(REPO, N, who, {}, { env: {}, ...io });
  await endLease(REPO, N, { ...who, route: "local" }, {}, { env: { PENDULUM_LEASE_HOLDER: "loop" }, ...io });
  assert.deepEqual(order, ["off", "release", "off"]);
});

test("an early lost-stage judgement leaves a stint alone once that stage's exit record is in it (dispatch.mjs stintUnended)", () => {
  const lease = { holder: "run:7:review:1", since: at(5) };
  const fresh = (exits, more = {}) => ({ facts: { lease: { holder: lease.holder, since: lease.since, live: true, ...more }, exits } });
  assert.equal(stintUnended(fresh([delivered]), lease, "review"), true, "no record of its own: judged");
  assert.equal(stintUnended(fresh([delivered, { kind: "waiting", stage: "review", at: at(8) }, { kind: "followed", stage: "act", at: at(9) }]), lease, "review"), false, "it wrote its end and kept its lease");
  assert.equal(stintUnended(fresh([{ ...delivered, at: at(8) }]), lease, "work"), false);
  assert.equal(stintUnended(fresh([{ ...delivered, at: at(8) }]), lease, "review"), true, "the other stage's record is not its end");
  assert.equal(stintUnended(fresh([delivered], { since: at(6) }), lease, "review"), false, "another stint");
  assert.equal(stintUnended(fresh([delivered], { unread: true }), lease, "review"), false);
  assert.equal(stintUnended(null, lease, "review"), false);
});

async function reviewStatus(comments, total = 0, blocked = []) {
  const onIssue = (c) => ({ ...c, issue_url: `https://api.github.com/repos/${REPO}/issues/${N}` });
  const plan = comment(`<!-- pendulum:${N}:plan -->\n## Plan\n\n${ledgerLine(LEDGER)}\n### Plan ledger`, at(-50));
  const world = {
    issues: [{ ...issue(), title: "Add sync", html_url: `https://github.com/${REPO}/issues/${N}`, created_at: at(-60), assignees: [], sub_issues_summary: { total: 0 }, issue_dependencies_summary: { total_blocked_by: total } }],
    blockedBy: { [N]: blocked },
    comments: [plan, ...comments].map(onIssue),
    pulls: [{ ...openPr(), html_url: `https://github.com/${REPO}/pull/77`, created_at: at(-1), head: { ref: `pendulum/${N}`, sha: "a".repeat(40), repo: { id: 1 } }, base: { ref: "main", repo: { id: 1 } } }],
    issueTypes: [],
  };
  const repo = { owner: "acme", name: "widgets", full: REPO };
  try {
    return (await driveWith(world, statusReads(repo), { login: "pendulum[bot]" })).value;
  } finally {
    setSelf("pendulum[bot]");
  }
}

test("#1866: status shows the missing dependency holding a reviewed PR", async () => {
  const [row] = (await reviewStatus([exitsC([{ ...delivered, stage: "review" }])], 2, [{ number: 3, state: "closed" }])).objectives;
  assert.deepEqual([row.now.kind, row.now.unseen], ["waiting-on", 1]);
});

test("#1866: counting a closed blocker preserves the missing review label warning", async () => {
  const [row] = (await reviewStatus([exitsC([delivered])], 1, [{ number: 3, state: "closed" }])).objectives;
  assert.equal(row.attention?.kind, "review-unlabelled");
});

test("pendulum status: an In-review row whose review stage went silent carries its attention, in its JSON and its text; a live one none", async () => {
  const v = await reviewStatus([exitsC([delivered]), card("review", at(2), "waiting")]);
  const [row] = v.objectives;
  assert.equal(row.attention.kind, "exit-missing");
  assert.equal(row.attention.command, `pendulum resume ${N} --repo ${REPO}`);
  assert.ok(renderStatus(v).split("\n").includes(`  - ${attentionText(N, row.attention)}`));
  // The same review still running under its renewed lease: nothing to tell, whatever time it is.
  const live = await reviewStatus([exitsC([delivered]), card("review", at(2)), leaseC({ since: new Date(Date.now() - 28 * 60_000).toISOString(), renewed: new Date(Date.now() - 60_000).toISOString() })]);
  assert.equal(live.objectives[0].attention, null);
});

test("review-unlabelled: a delivered PR whose review label a person took off, until it is back or a review recorded its end", () => {
  const a = attention([exitsC([delivered])], { now: 40 });
  assert.deepEqual([a.kind, a.since, a.evidence.pr], ["review-unlabelled", at(0), 77]);
  assert.equal(attention([exitsC([delivered])], { pr: openPr({ labels: [{ name: "pendulum:review-trigger" }] }), now: 40 }), null);
  assert.equal(attention([exitsC([delivered, { ...delivered, stage: "review", at: at(9) }])], { now: 40 }), null);
});

test("a started local Objective with no serve here: start, status and doctor give one reason and the serve to start; a serve here or a live lease gives none (#1677)", async () => {
  const repo = { owner: "acme", name: "widgets", full: REPO };
  const checkout = "/src/widgets";
  const local = { ...issue(["pendulum:objective", "pendulum:local"]), title: "Add sync", html_url: `https://github.com/${REPO}/issues/${N}`, created_at: at(-60), assignees: [], sub_issues_summary: { total: 0 } };
  const held = leaseC({ holder: "box:1:n:m:b", route: "local", action: "work", since: new Date().toISOString(), renewed: new Date().toISOString() });
  const told = async (serve, lease = null) => {
    const world = { issues: [local], comments: lease ? [{ ...lease, issue_url: `https://api.github.com/repos/${REPO}/issues/${N}` }] : [], pulls: [], issueTypes: [] };
    const view = (await driveWith(world, statusReads(repo, { here: { serve, checkout } }), { login: "pendulum[bot]" })).value;
    setSelf("pendulum[bot]");
    const { attention } = view.objectives[0];
    const rows = await localServeChecks({ inputs: {}, repo, serve, checkout, list: async () => [local], lease: async () => lease && { live: true } });
    const next = haltNext({ kind: "start", outcome: "already", route: "local", repo: REPO, issue: N, to: { state: "Queued" }, stage: lease && { holder: "box" } }, { serve, checkout }).filter((x) => x.command.startsWith("pendulum serve"));
    return { status: attention && [attention.reason, attention.command], start: next.map((x) => [x.why, x.command]), doctor: rows };
  };
  const { status, start, doctor } = await told(null);
  assert.equal(status[1], `pendulum serve --checkout ${checkout}`);
  assert.deepEqual(start, [status]);
  assert.deepEqual([doctor.length, doctor[0].status, doctor[0].fix, doctor[0].detail.includes(`#${N}`), doctor[0].detail.endsWith(status[0])], [1, "WARN", status[1], true, true]);
  const quiet = { status: null, start: [], doctor: [] };
  assert.deepEqual(await told({ running: true, checkout }), quiet, "a serve runs here");
  assert.deepEqual(await told(null, held), quiet, "a loop holds its lease");
});
