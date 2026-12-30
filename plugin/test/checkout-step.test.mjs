// The progress card at the stage's start (#1072): the card is posted before the checkout is prepared, the Git LFS
// download's progress and the step that follows are written to that same card, at the card's own cadence, and a stage
// that Blocks while its checkout is prepared ends the card Blocked.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { LIVE_EVERY_MS, checkoutStep, endStep, progressReporter } from "../scripts/lib/session.mjs";
import { repoOf } from "../scripts/lib/github.mjs";
import { lastRecord, marker, spendParts, stageSpendLine } from "../scripts/lib/logic.mjs";
import { lfsWords, progressCard, progressData } from "../scripts/lib/progress-card.mjs";
import { progressNowOf } from "../scripts/lib/status.mjs";

const MB = 1048576;
const START = Date.parse("2026-12-12T06:15:00Z");
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

/** The stage's real reporter (batched, as a stage's is) over a writer that records each create and each edit. */
function stage(t, { stageName = "work" } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const calls = [];
  const writer = {
    write: async (body) => (calls.push({ how: "create", body }), { id: 9, created_at: new Date(Date.now()).toISOString() }),
    patch: async (id, body) => (calls.push({ how: "edit", id, body }), id),
    writeNow: (id, body) => (calls.push({ how: "edit", id, body }), { ok: true }),
  };
  const p = progressReporter(repoOf("acme/app"), 1013, { token: () => "t" }, { stage: stageName, runId: "1", harness: "codex", model: "gpt-6.1-sol", soFar: null, env: { PENDULUM_TIME_ZONE: "UTC" }, writer });
  return { p, calls, now: () => lastRecord(calls.at(-1).body, "now") };
}

test("#1072: the card is posted before the checkout is prepared; its download and the next step edit that one card", async (t) => {
  const { p, calls, now } = stage(t);
  const preparing = await checkoutStep(p);
  await settle();
  // Before any checkout work: the card is on the issue, its Now row the checkout step, from the stage's start.
  assert.deepEqual(calls.map((c) => c.how), ["create"]);
  assert.deepEqual(now(), { step: "preparing the checkout · 0 s", since: "2026-12-12T06:15:00Z" });

  // The download's total, then bytes: nothing is written inside the card's interval.
  preparing.onProgress({ doneBytes: 0, totalBytes: 993 * MB });
  t.mock.timers.tick(60_000);
  preparing.onProgress({ doneBytes: 80 * MB, totalBytes: 993 * MB });
  await settle();
  assert.equal(calls.length, 1);

  // Once the interval has passed, the next report edits the same comment with the megabytes done of the total.
  t.mock.timers.tick(LIVE_EVERY_MS);
  preparing.onProgress({ doneBytes: 430 * MB, totalBytes: 993 * MB });
  await settle();
  assert.deepEqual(calls.map((c) => [c.how, c.id ?? null]), [["create", null], ["edit", 9]]);
  assert.deepEqual(now(), { step: "preparing the checkout · downloading Git LFS files, 430 of 993 MB · 6 min", since: "2026-12-12T06:15:00Z" });

  // A download that reports nothing for a while still has its card move, at the same interval and no oftener.
  t.mock.timers.tick(LIVE_EVERY_MS - 1000);
  await settle();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(calls.length, 3);

  // The checkout is ready: the step that follows is written at once, to the same card, and the heartbeat has stopped.
  preparing.onProgress({ doneBytes: 993 * MB, totalBytes: 993 * MB });
  preparing.end();
  await p("harness codex (gpt-6.1-sol) attempt 1", { step: "work", harness: "codex", model: "gpt-6.1-sol", attempt: 1 });
  await settle();
  assert.deepEqual(calls.slice(3).map((c) => [c.how, c.id]), [["edit", 9]]);
  assert.equal(calls.filter((c) => c.how === "create").length, 1);
  assert.equal(now().since, "2026-12-12T06:26:00Z");
  t.mock.timers.tick(3 * LIVE_EVERY_MS);
  await settle();
  assert.equal(calls.length, 4);
});

test("#1962: a parent's work stage reports its comparison from checkout onward", async (t) => {
  const { p, calls } = stage(t);
  p.compares = true;
  const preparing = await checkoutStep(p);
  await p.settled();
  preparing.end();
  const body = `${marker(1013, "progress", `work:${p.runId}`)}\n${calls[0].body}`;
  assert.equal(progressNowOf([{ body }], 1013, () => true).kind, "compare");
});

test("#1072: a stage that Blocks while its checkout is prepared ends the same card Blocked", async (t) => {
  const { p, calls } = stage(t, { stageName: "review" });
  const preparing = await checkoutStep(p);
  await settle();
  t.mock.timers.tick(2 * 60_000);
  preparing.end();
  const reason = "this repository's .gitattributes uses Git LFS and git-lfs is not installed here";
  // As a stage's end writes them: its final spend line, then its exit line.
  const line = stageSpendLine({ usd: 0, exit: "blocked" });
  p.spend(line.usd, line.parts, line.ledger);
  await p(`exit: blocked (${reason}); usd 0`, endStep({ issue: 1013, exit: "blocked", reason, applied: { exit: "blocked", cause: "setup" } }));
  await p.settled();
  await settle();
  assert.deepEqual([...new Set(calls.map((c) => c.id ?? 9))], [9]);
  assert.equal(calls.filter((c) => c.how === "create").length, 1);
  assert.equal(spendParts(calls.at(-1).body)?.exit, "blocked");
  // Ended: no Now row, and nothing is written after the end.
  assert.equal(lastRecord(calls.at(-1).body, "now"), null);
  const ended = calls.length;
  t.mock.timers.tick(3 * LIVE_EVERY_MS);
  await settle();
  assert.equal(calls.length, ended);
});

test("#1072: the checkout step's words, with and without a download", () => {
  const card = (step, now, more = []) => {
    const lines = [[START, "setup: preparing the checkout", step], ...more];
    const args = { stage: "work", issue: 1013, started: START, now, lines, zone: "UTC" };
    return { now: progressCard(args).now?.step ?? null, rows: progressData(args).rows.map((r) => [r.kind, r.took]) };
  };
  const min = 60_000;
  // No report yet, and a checkout with nothing to download: the step and how long it has run.
  assert.equal(card({ step: "setup", span: true, checkout: true }, START + 2 * min).now, "preparing the checkout · 2 min");
  assert.equal(card({ step: "setup", span: true, checkout: true, lfsDone: 0, lfsTotal: 0 }, START + 2 * min).now, "preparing the checkout · 2 min");
  assert.equal(card({ step: "setup", span: true, checkout: true, lfsDone: 430 * MB, lfsTotal: 993 * MB }, START + 7 * min).now, "preparing the checkout · downloading Git LFS files, 430 of 993 MB · 7 min");
  // Ended: its time is the Set up row's, and the setup line that follows is the Now row as before.
  const done = { step: "setup", span: true, checkout: true, lfsDone: 993 * MB, lfsTotal: 993 * MB, end: START + 15 * min };
  assert.deepEqual(card(done, START + 16 * min, [[START + 15 * min, "re-entry: fresh", { step: "setup", session: "fresh" }]]), { now: "setting up · 1 min", rows: [["setup", 15 * min]] });
  // The download in words: all of it, part of it, a small one, none.
  assert.deepEqual(
    [{ lfsDone: 993 * MB, lfsTotal: 993 * MB }, { lfsDone: 430 * MB, lfsTotal: 993 * MB }, { lfsDone: 1200 * MB, lfsTotal: 1286 * MB }, { lfsDone: 10, lfsTotal: 2000 }, { lfsDone: 0, lfsTotal: 0 }, { lfsDone: null, lfsTotal: null }].map(lfsWords),
    ["993 MB", "430 of 993 MB", "1,200 of 1,286 MB", "1 of 1 MB", null, null],
  );
});

test("#1072, #617: a work stage that may be a send-back's rebase names no kind on its card until its mirror says", async (t) => {
  const head = (c) => /^\*\*(?:\S+) ([^*]+)\*\*/.exec(c.body.split("\n")[0])?.[1] ?? null;
  // A send-back's rebase: posted before the checkout is prepared, then a Rebase from the write after it knows.
  const rebase = stage(t);
  rebase.p.kindPending();
  const preparing = await checkoutStep(rebase.p);
  await settle();
  t.mock.timers.tick(LIVE_EVERY_MS);
  await settle();
  preparing.end();
  rebase.p.rebaseStage();
  await rebase.p("re-entry: fresh (resume policy is fresh)", { step: "setup", session: "fresh (resume policy is fresh)" });
  await settle();
  assert.deepEqual(rebase.calls.map(head), ["Starting", "Starting", "Rebase running"]);
  t.mock.timers.reset();

  // The same stage when its branch is not behind is a Work stage from the write after; one that ends first is too.
  const kind = (pending, exit = null) => progressData({ stage: "work", issue: 1013, started: START, now: START + 60_000, lines: [[START, "setup: preparing the checkout", { step: "setup", span: true, checkout: true }]], pending, exit, zone: "UTC" }).name;
  assert.deepEqual([kind(true), kind(false), kind(true, "blocked")], [null, "Work", "Work"]);
  assert.equal(progressData({ stage: "review", issue: 1013, started: START, now: START, lines: [], zone: "UTC" }).name, "Review");
});
