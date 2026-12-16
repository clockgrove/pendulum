import "./temp.mjs";
// attentionOf (lib/attention.mjs): an Objective nothing on any route takes on, decided on the facts reconcile reads and
// its own decision, with record times compared only with each other. The facts are built the way a pass reads them,
// from comments given as plain values (the lease, the exit records, the stage card), through reconcile's factsOf.
import { test } from "node:test";
import assert from "node:assert/strict";
import { attentionAnchor, attentionOf, attentionText, draftedOf } from "../scripts/lib/attention.mjs";
import { LEASE_MS, exitRecordedIn, exitsBody, factsOf, leaseBody, reconcile, stageCardOf } from "../scripts/lib/reconcile.mjs";
import { setSelf, spendMarker } from "../scripts/lib/logic.mjs";
import { renderStatus, statusReads } from "../scripts/lib/status.mjs";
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

test("a long live stage is never a stall: a 28-minute review whose lease renews, whatever its labels or PR show (2026-12-15)", () => {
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
  assert.equal(attention([exitsC([{ ...delivered, at: at(10) }]), card("review", at(6), "waiting")], { now: 40 }), null);
  // A decision that starts something (the review label back on) needs no one.
  assert.equal(attention([exitsC([delivered]), card("review", at(6), "waiting")], { now: 40, pr: openPr({ labels: [{ name: "pendulum:review" }] }) }), null);
});

test("pr-closed and drafted-silently: reconcile waits on the PR, closed unmerged or made a draft by Pendulum with nothing recorded", () => {
  const closed = attention([exitsC([delivered])], { pr: openPr({ state: "closed", closed_at: at(3) }), now: 30 });
  assert.deepEqual([closed.kind, closed.since, closed.evidence.pr.number], ["pr-closed", at(3), 77]);
  const draft = openPr({ draft: true });
  const own = draftedOf([{ event: "convert_to_draft", created_at: at(4), actor: bot }, { event: "labeled", created_at: at(5), actor: bot }]);
  assert.deepEqual(own, { at: at(4), own: true, actor: "pendulum[bot]" });
  const silent = attention([exitsC([delivered])], { pr: draft, drafted: own, now: 30 });
  assert.deepEqual([silent.kind, silent.since], ["drafted-silently", at(4)]);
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

test("a stage's exit reads back only when the newest record is its kind, written in its lease's stint (exitRecordedIn)", () => {
  const lease = leaseC({ since: at(5), renewed: at(9) });
  assert.equal(exitRecordedIn([exitsC([delivered, { kind: "waiting", stage: "review", at: at(8), pr: 77 }]), lease], N, "run:7", "waiting"), true);
  assert.equal(exitRecordedIn([exitsC([delivered]), lease], N, "run:7", "waiting"), false, "its record never landed");
  assert.equal(exitRecordedIn([exitsC([{ kind: "waiting", stage: "review", at: at(2), pr: 77 }]), lease], N, "run:7", "waiting"), false, "an earlier stage's record of that kind");
  assert.equal(exitRecordedIn([exitsC([{ kind: "waiting", stage: "review", at: at(8), pr: 77 }])], N, "run:7", "waiting"), true, "its lease gone: the kind decides");
});

test("pendulum status: an In-review row whose review stage went silent carries its attention, in its JSON and its text; a live one none", async () => {
  const onIssue = (c) => ({ ...c, issue_url: `https://api.github.com/repos/${REPO}/issues/${N}` });
  const world = (comments) => ({
    issues: [{ ...issue(), title: "Add sync", html_url: `https://github.com/${REPO}/issues/${N}`, created_at: at(-60), assignees: [], sub_issues_summary: { total: 0 } }],
    comments: comments.map(onIssue),
    pulls: [{ ...openPr(), html_url: `https://github.com/${REPO}/pull/77`, created_at: at(-1), head: { ref: `pendulum/${N}`, sha: "a".repeat(40) }, base: { ref: "main" } }],
    issueTypes: [],
  });
  const repo = { owner: "acme", name: "widgets", full: REPO };
  // Pendulum's plan comment with its ledger, so a reviewed PR is one reconcile merges.
  const plan = comment(`<!-- pendulum:${N}:plan -->\n## Plan\n\n${ledgerLine(LEDGER)}\n### Plan ledger`, at(-50));
  const view = async (comments) => {
    try {
      return (await driveWith(world([plan, ...comments]), statusReads(repo), { login: "pendulum[bot]" })).value;
    } finally {
      setSelf("pendulum[bot]");
    }
  };
  const v = await view([exitsC([delivered]), card("review", at(2), "waiting")]);
  const [row] = v.objectives;
  assert.equal(row.attention.kind, "exit-missing");
  assert.equal(row.attention.command, `pendulum resume ${N} --repo ${REPO}`);
  assert.ok(renderStatus(v).split("\n").includes(`  - ${attentionText(N, row.attention)}`));
  // The same review still running under its renewed lease: nothing to tell, whatever time it is.
  const live = await view([exitsC([delivered]), card("review", at(2)), leaseC({ since: new Date(Date.now() - 28 * 60_000).toISOString(), renewed: new Date(Date.now() - 60_000).toISOString() })]);
  assert.equal(live.objectives[0].attention, null);
});
