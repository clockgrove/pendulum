import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { objectiveStages } from "../scripts/lib/finish-card.mjs";
import { localSpendOf } from "../scripts/lib/github.mjs";
import { decisionsReadMarker, decisionsReadOf, ledgerMarker, ledgerOfComment, marker, rebaseCostMarker, recordLine, selfLogin, setPendulumApp, setSelf, spendMarker, spendParts, stageSections } from "../scripts/lib/logic.mjs";
import { CONTENT, OUTAGE, RATE_LIMIT_SPENT, githubOrigin, networkBack, resetNetwork, waitOutages } from "../scripts/lib/network.mjs";
import { progressCard, progressData } from "../scripts/lib/progress-card.mjs";
import { PROGRESS_LEDGER_ROOM, foldedStage, latestProgress, progressHistory, progressReporter } from "../scripts/lib/session.mjs";
import { stageWaits } from "../scripts/lib/stage.mjs";

const start = "2026-12-12T23:00:00Z";
const next = "2026-12-13T00:10:00Z";
const work = marker(7, "progress", "work:1");
const review = marker(7, "progress", "review:2");

function card(log = "") {
  const prior = { created_at: start, updated_at: "2026-12-12T23:59:00Z", body: [work, log, spendMarker(3, { exit: "delivered" })].join("\n") };
  const history = progressHistory([prior], 7, review);
  const body = history.fit([recordLine("posted", { at: next, exit: "delivered" }), spendMarker(2, { exit: "delivered" })].join("\n"));
  return { ...prior, user: { type: "User", login: "owner" }, author_association: "OWNER", updated_at: next, body: `${review}\n${body}` };
}

test("two sections give the finish card two starts and spends", () => {
  const { stages } = objectiveStages({ issue: 7, comments: [card()], mine: () => true });
  assert.deepEqual(stages.map((s) => [s.start, s.usd]), [[start, 3], [next, 2]]);
});

test("a cut section retains its spend", () => {
  const c = card("x".repeat(PROGRESS_LEDGER_ROOM));
  assert.ok(c.body.length <= PROGRESS_LEDGER_ROOM);
  assert.equal(spendParts(stageSections([c], 7)[0].body)?.usd, 3);
});

test("when the records cannot fit the old card keeps every stage", () => {
  const history = progressHistory([card()], 7, marker(7, "progress", "work:3"));
  assert.equal(history.fit("x".repeat(PROGRESS_LEDGER_ROOM)), null);
  assert.deepEqual(stageSections([{ body: history.original }], 7).map((c) => spendParts(c.body).usd), [3, 2]);
});

function asOwner(t) {
  const self = selfLogin();
  t.after(() => setSelf(self));
  setSelf("owner");
}

test("a running stage from another release keeps its separate card", (t) => {
  asOwner(t);
  const shared = card();
  const active = { ...shared, body: `${marker(7, "progress", "work:other")}\n${spendMarker(1, { running: true })}` };
  assert.equal(latestProgress([shared, active], 7, marker(7, "progress", "work:3")), shared);
});

test("a stage whose section stands under the login and the App counts once, by its newest", (t) => {
  asOwner(t);
  t.after(() => setPendulumApp(null));
  setPendulumApp(7);
  const section = (usd, updated, by) => ({ created_at: start, updated_at: updated, body: `${work}\n${spendMarker(usd, { exit: "delivered" })}`, ...by });
  const login = section(4, start, { id: 1, user: { type: "User", login: "owner" } });
  const app = section(5, next, { id: 2, user: { type: "Bot", login: "x[bot]" }, performed_via_github_app: { id: 7, slug: "x" } });
  assert.deepEqual(stageSections([login, app], 7).map((c) => spendParts(c.body).usd), [5]);
});

test("an edit after midnight leaves yesterday's dollars on yesterday", () => {
  assert.equal(localSpendOf([card()], start.slice(0, 10)).usd, 3);
});

const since = Date.parse(next);
const wait = { origin: githubOrigin(), host: "api.github.com", quota: CONTENT, since, resetAt: since + 60000 };

test("the Now row takes the open GitHub request's start and reset", () => {
  const args = { stage: "review", started: since - 1000, now: since + 3000, lines: [[since - 1000, "", { step: "review" }], [since + 1000, "", { step: "github", ...wait }]] };
  const { current } = progressData(args);
  assert.deepEqual([progressCard(args).now.since, current.quota, current.resetAt], [since, CONTENT, wait.resetAt]);
});

test("a request waiting beside a command shows only while the stage is idle", () => {
  const shown = [];
  const stage = stageWaits((w) => shown.push(w));
  stage.activity(true);
  const back = stage.onWait(wait);
  assert.equal(shown.length, 0);
  stage.activity(false);
  back();
  assert.deepEqual(shown, [wait, null]);
});

test("GitHub waits share one row and leave their time out of the interrupted step", () => {
  const lines = [[0, "", { step: "ci", wait: true, end: 12 }], [2, "", { step: "github", end: 4 }], [6, "", { step: "github", end: 9 }]];
  const { rows } = progressData({ stage: "work", started: 0, now: 12, lines, exit: "delivered" });
  assert.deepEqual(rows.map((r) => [r.kind, r.took]), [["ci", 7], ["github", 5]]);
});

const report = (writer) => progressReporter({ full: "o/r" }, 7, {}, { stage: "review", runId: "2", soFar: null, writer });
const merged = (at) => {
  const key = marker(7, "progress", "merge:3");
  const history = progressHistory([card()], 7, key);
  return { ...card(), id: 1, body: `${key}\n${history.fit(decisionsReadMarker({ "comment:1": at }))}` };
};
const readAt = (body) => decisionsReadOf([{ ...card(), body }], { issue: 7, self: "owner" })["comment:1"];

test("a successor leaves a running stage its card before it learns of the lost lease", (t) => {
  asOwner(t);
  const active = { ...card(), body: [work, recordLine("posted", { at: start, exit: null }), spendMarker(1, { running: true })].join("\n") };
  assert.equal(latestProgress([active], 7, review), undefined);
});

test("after losing the lease the next status goes to a new comment", async () => {
  const targets = [];
  const p = report({ write: async () => targets.push(null), patch: async (id) => targets.push(id) });
  await p("", { step: "review" });
  await p.settled();
  p.lost({ holder: "next" });
  await p("", { step: "ci" });
  await p.settled();
  assert.deepEqual(targets, [null, null]);
});

test("a stop leaves a successor’s delivered section on its own card", async (t) => {
  asOwner(t);
  const successor = { ...card(), id: 1, body: [marker(7, "progress", "work:3"), spendMarker(4, { exit: "delivered" }), ledgerMarker([{ label: "work", usd: 4 }])].join("\n") };
  const targets = [];
  const p = report({ write: async () => 1, readNow: () => ({ ok: true, data: successor }), writeNow: (id) => (targets.push(id), { ok: true }) });
  await p("", { step: "review" });
  await p.settled();
  p.spend(12);
  p.flushNow();
  assert.deepEqual(targets, [null]);
});

test("a later card edit cannot turn a detached stage’s final spend back into its running estimate", () => {
  const shared = card();
  const running = { ...shared, body: [work, spendMarker(1, { running: true })].join("\n") };
  const body = progressHistory([running], 7, review).fit(spendMarker(4, { exit: "delivered" }));
  const latest = { ...shared, updated_at: "2026-12-13T00:11:00Z", body: [work, spendMarker(12, { exit: "delivered" }), ledgerMarker([{ label: "work", usd: 12 }])].join("\n") };
  const edited = { ...shared, updated_at: "2026-12-13T00:12:00Z", body: `${review}\n${body}` };
  const paste = { ...latest, user: { login: "other" }, author_association: "NONE", updated_at: edited.updated_at };
  const comments = [latest, edited, paste];
  const stages = stageSections(comments, 7).filter((c) => c.user.login === "owner");
  assert.deepEqual(stages.map((c) => spendParts(c.body).exit), ["delivered", "delivered"]);
  assert.equal(ledgerOfComment(stages[0].body).ledger[0].usd, 12);
  assert.equal(localSpendOf(comments, next.slice(0, 10)).usd, 16);
});

test("a GitHub wait and its resumption keep the merge pass’s latest read record", async (t) => {
  asOwner(t);
  const reads = [[], [merged(start)], [merged(next)]];
  const kept = [];
  const p = report({
    read: async () => reads.shift(),
    write: async () => 1,
    patch: async (id, body) => {
      kept.push(readAt(`${review}\n${body}`));
      return id;
    },
  });
  await p("", { step: "review" });
  await p.settled();
  p.wait(wait);
  await p.settled();
  p.wait(null);
  await p.settled();
  assert.deepEqual(kept, [start, next]);
});

test("a delayed card edit retries with the merge record without opening a stage wait", async (t) => {
  asOwner(t);
  t.after(resetNetwork);
  t.mock.method(OUTAGE, "sleep", async () => {});
  const shown = [];
  waitOutages(stageWaits((value) => shown.push(value)));
  const reads = [[], [merged(next)]];
  let saved;
  const p = report({
    read: async () => reads.shift(),
    write: async () => 1,
    patch: async (id, body, signal) => {
      if (reads.length) await networkBack(wait.origin, RATE_LIMIT_SPENT, { resetAt: Date.now() });
      signal.throwIfAborted();
      saved = body;
      return id;
    },
  });
  await p("", { step: "review" });
  await p.settled();
  await p("", { step: "ci" });
  await p.settled();
  assert.deepEqual(shown, []);
  assert.equal(readAt(`${review}\n${saved}`), next);
});

test("a rollover keeps the merge record added while the new card was posting", async (t) => {
  asOwner(t);
  const reads = [[{ ...card(), id: 1 }], [merged(next)]];
  let restored;
  const p = report({
    read: async () => reads.shift(),
    patch: async (id) => id,
    write: async () => 2,
    restore: async (id, body) => { restored = body; },
  });
  await p("", { step: "review" });
  await p.settled();
  await p.decisionsRead({ ["x".repeat(PROGRESS_LEDGER_ROOM)]: next });
  assert.equal(readAt(restored), next);
});

test("a folded conflict stage takes its kind from the rebase record", () => {
  assert.equal(foldedStage([work, rebaseCostMarker({ usd: 1, conflict: true })].join("\n")), "rebase");
});

test("folding removes the card heading and keeps its table", () => {
  const table = "| |";
  const prior = { ...card(), body: [work, "**a** · b", "c", table].join("\n") };
  const body = progressHistory([prior], 7, review).fit("");
  const [folded] = stageSections([{ body: `${review}\n${body}` }], 7);
  assert.equal(folded.body.split("\n")[1], table);
});
