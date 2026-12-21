// Single-writer records, their steps driven with GitHub's answers as plain values: the claim comment, the one part with
// several writers, written under the Objective's record lock (launch.mjs recordSteps, recordWrite); the vendor comment,
// written by the one booker holding the stage's book lock (vendorSteps, vendorComment). That the lock lets one writer
// in at a time is GitHub's ref create (lock.test.mjs).
import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VERCEL_RATES } from "../scripts/lib/adapters/sandbox-vercel.mjs";
import { marker, sandboxRecord, sandboxRecordOf, setSelf, spendOf } from "../scripts/lib/logic.mjs";
import { claimCommentOf, recordBody, recordRequest, recordSteps, recordWrite, sameRecord, vendorComment, vendorRecord, vendorSteps } from "../scripts/launch.mjs";
import { inOrder, noAnswer, refusal, stepsOf } from "./fixtures/steps.mjs";

const BOT = { login: "pendulum-app[bot]", type: "Bot" };
const BASE = { repositoryId: "R_1", tree: "t".repeat(40) };
setSelf(BOT.login);
const N = 7;
const HEAD = marker(N, "sandbox");
const NOW = Date.parse("2026-11-09T09:30:00Z");
const claimComment = (rec, id = 101, user = BOT) => ({ id, user, body: `${HEAD}\n${recordBody(rec)}` });
/** A step's kind, for the order the steps came in. */
const kind = (s) => s.lock ?? s.read ?? s.write ?? `pause ${s.pause}`;
/** The record lock free (taken, released) and the comments read `comments` (a list: one per read, the last kept). */
const PAUSES = { "pause 1000": null, "pause 2000": null };
const free = (comments, more = {}) => inOrder({ ...PAUSES, commit: { sha: "c1" }, create: {}, swap: {}, ref: refusal(404), comments, comment: { id: 101 }, ...more }, kind);
const write = (next, answer) => stepsOf(recordSteps(N, next, { base: BASE, now: () => NOW }), answer);

test("claims over one read record: the claim goes in only while the record is as read; the others, the sweep's too, are told", async () => {
  const read = { vendor: "vercel", stage: "work", state: "stopped", claim: "000000000000", launches: [] };
  const claimer = (claim) => (cur) => (sameRecord(cur, read) ? { ...read, state: "running", claim } : null);
  const first = recordWrite([claimComment(read)], N, claimer("aaaaaaaaaaaa"), NOW);
  assert.deepEqual(first.result, { ok: true, record: { ...read, state: "running", claim: "aaaaaaaaaaaa" } });
  assert.equal(first.write.id, 101, "the claim comment itself, patched");
  const after = [{ id: 101, user: BOT, body: first.write.body }];
  for (const claim of ["bbbbbbbbbbbb", "sweep-cccccccccccc"]) {
    const late = recordWrite(after, N, claimer(claim), NOW);
    assert.deepEqual([late.result.refused, late.result.record.claim, late.write], [true, "aaaaaaaaaaaa", null], `${claim}: told the winner's claim, nothing written`);
  }
  // As steps: a refused claim writes nothing, and the lock still goes.
  const told = await write(claimer("bbbbbbbbbbbb"), free([after]));
  assert.equal(told.value.refused, true);
  assert.deepEqual(told.asked.map(kind), ["commit", "create", "comments", "swap", "ref"]);
  assert.ok(sameRecord(sandboxRecord(after, N), { ...read, state: "running", claim: "aaaaaaaaaaaa" }), "a read and the record it says are the same, the comment's own id and time aside");
});

test("record lock: another's lock waits and tries again, five times at most; a refused create with no ref after it is a try", async () => {
  const held = await write(() => ({}), inOrder({ ...PAUSES, commit: { sha: "c1" }, create: refusal(422), ref: (s) => ({ ref: s.ref, object: { sha: "h1", type: "commit" } }), object: () => ({ message: `refs/pendulum-launch/${N}/record-sandbox`, author: { name: "Pendulum", email: "pendulum@users.noreply.github.com", date: new Date().toISOString() } }) }, kind));
  assert.deepEqual(held.value, { contended: true });
  assert.deepEqual(held.asked.filter((s) => "pause" in s).map((s) => s.pause), [2000, 2000, 2000, 2000]);
  assert.equal(held.asked.filter((s) => s.lock === "create").length, 5);
  assert.ok(!held.asked.some((s) => s.read || s.write), "nothing read or written without the lock");
  const shown = [{ id: 101, user: BOT, body: recordWrite([], N, () => ({}), NOW).write.body }];
  const flicker = await write(() => ({}), free([[], shown], { create: [refusal(422), refusal(422), {}], ref: refusal(404) }));
  assert.deepEqual(flicker.asked.map(kind), ["commit", "create", "ref", "create", "ref", "pause 2000", "commit", "create", "comments", "comment", "comments", "swap", "ref"], "the lock came and went between the create and the read: the next try decides");
  assert.equal(flicker.value.ok, true);
});

test("claim comment: the oldest of Pendulum's own, read back until the list shows the write, the lock released after, whatever happened", async () => {
  const rec = { vendor: "vercel", stage: "work", state: "running", claim: "aaaaaaaaaaaa", launches: [] };
  const comments = [claimComment(rec, 5, { login: "someone", type: "User" }), claimComment(rec, 9), claimComment(rec, 3)];
  assert.equal(claimCommentOf(comments, N).id, 3);
  const add = (cue) => (cur) => ({ ...(cur || {}), launches: [...(cur?.launches || []), { cue }] });
  assert.deepEqual(recordWrite(comments, N, add("w0"), NOW).write.id, 3);
  assert.equal(recordWrite([], N, add("w0"), NOW).write.id, null, "none yet: one is posted");
  // The requests those writes are: the claim comment updated in place, a new one posted on the issue; the list read whole.
  const repo = { full: "acme/widgets" };
  assert.deepEqual(recordRequest(repo, { write: "comment", n: N, id: 3, body: "b" }), { method: "PATCH", path: "repos/acme/widgets/issues/comments/3", body: { body: "b" } });
  assert.deepEqual(recordRequest(repo, { write: "comment", n: N, id: null, body: "b" }), { method: "POST", path: `repos/acme/widgets/issues/${N}/comments`, body: { body: "b" } });
  assert.deepEqual(recordRequest(repo, { read: "comments", n: N }), { method: "GET", path: `repos/acme/widgets/issues/${N}/comments?per_page=100`, paginate: true });
  // Writers in turn, each over the record as the one before it left it: every change is in, in one comment.
  let now = [];
  for (const w of ["w0", "w1", "w2", "w3", "w4"]) {
    const { write: c } = recordWrite(now, N, add(w), NOW);
    now = [{ id: c.id ?? 101, user: BOT, body: c.body }];
  }
  assert.deepEqual(sandboxRecordOf(now[0].body).launches.map((l) => l.cue), ["w0", "w1", "w2", "w3", "w4"]);
  // A list that lags the write: read again, a second apart, until it shows it; four reads at most, then on.
  const body = recordWrite(comments, N, add("w5"), NOW).write.body;
  const lagging = await write(add("w5"), free([comments, comments, [{ ...comments[2], body }]]));
  assert.equal(lagging.value.ok, true);
  assert.deepEqual(lagging.asked.map(kind), ["commit", "create", "comments", "comment", "comments", "pause 1000", "comments", "swap", "ref"]);
  const stuck = await write(add("w5"), free([comments]));
  assert.deepEqual(stuck.asked.map(kind).slice(3, -2), ["comment", "comments", "pause 1000", "comments", "pause 1000", "comments", "pause 1000", "comments"]);
  assert.equal(stuck.value.ok, true, "the write went in; the next holder reads it");
  const failed = await write(add("w5"), free([comments], { comment: refusal(502) }));
  assert.equal(failed.error.status, 502);
  assert.deepEqual(failed.asked.map(kind).slice(-2), ["swap", "ref"], "the lock goes even when the write fails");
  const unreleased = await write(add("w5"), free([comments, [{ ...comments[2], body }]], { swap: refusal(0), ref: (s) => ({ ref: s.ref, object: { sha: "c1", type: "tag" } }) }));
  assert.equal(unreleased.value.ok, true, "a release that fails is logged: the lock is taken over once stale");
});

test("vendor booking: one booker writes the stage's vendor comment, keyed by its progress comment, never the progress comment; the daily sum counts each once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() }); // the bodies compared below name the time they were written
  const claim = "0123456789ab";
  const progress = { id: 50, user: BOT, body: `${marker(N, "progress", `work:9-${claim}`)}\nPendulum work run 9-${claim}.\n- 03:00Z setup\n<!-- pendulum:spend {"usd":0.5} -->` };
  // A record whose own run is unknown: the vendor comment still keys as the stage's progress comment.
  const rec = { id: "pendulum-abc", vendor: "vercel", stage: "work", claim, meter: { base: { wallMs: 0, activeCpuMs: 0 }, created: false, ceilingUsd: 0.3, stored: { ms: 0, bytes: null }, vcpus: 2 } };
  const after = { wallMs: 120_000, activeCpuMs: 30_000, memoryMb: 4096, vcpus: 2 };
  const usage = { dir: mkdtempSync(join(tmpdir(), "pendulum-usage-")), name: `pendulum-usage-${N}` };
  writeFileSync(join(usage.dir, "result.json"), JSON.stringify({ harness: "claude", usd: 0.5, runs: 1 }));
  const booked = vendorRecord({ adapter: { rates: VERCEL_RATES }, n: N, record: rec, after, settled: true, state: "stopped", usage });
  assert.ok(booked.vendor.usd > 0);
  const args = { n: N, record: rec, state: "stopped", cost: booked.cost, rates: VERCEL_RATES, model: booked.model };
  const keyed = vendorComment([progress], args);
  assert.equal(keyed.id, null, "none yet: posted");
  assert.ok(keyed.body.startsWith(`${marker(N, "vendor", `work:9-${claim}`)}\n`), "keyed as the stage's progress comment");
  assert.match(keyed.body, /sandbox `pendulum-abc` stopped/);
  const sum = [progress.body, keyed.body].reduce((t, b) => t + spendOf(b).usd, 0);
  assert.ok(Math.abs(sum - (0.5 + booked.vendor.usd)) < 1e-9, "the daily sum counts model and vendor once each");
  const alone = vendorComment([], args);
  assert.ok(alone.body.startsWith(`${marker(N, "vendor", `work:${claim}`)}\n`), "no progress comment: the record's own key");
  assert.ok(Math.abs(spendOf(alone.body).usd - (0.5 + booked.vendor.usd)) < 1e-9, "and the model's dollars ride on the vendor comment");
  assert.equal(vendorComment([progress, { id: 60, user: BOT, body: keyed.body }], args).id, 60, "one comment, updated again");
  // As steps: the comments read, the book lock taken, then the one write; another booker holding it writes nothing.
  const book = (answers) => stepsOf(vendorSteps({ ...args, base: BASE }), inOrder(answers, kind));
  const one = await book({ comments: [[progress]], commit: { sha: "c1" }, create: {}, comment: { id: 61 } });
  assert.deepEqual(one.asked.map(kind), ["comments", "commit", "create", "comment"]);
  assert.equal(one.asked[1].body.message.split("\n")[0], `refs/pendulum-launch/${N}/work-book-${claim}`);
  assert.deepEqual([one.asked[3].id, one.asked[3].body], [null, keyed.body]);
  const second = await book({ comments: [[progress]], commit: { sha: "c2" }, create: refusal(422), ref: (s) => ({ ref: s.ref, object: { sha: "c1", type: "commit" } }), object: (s) => ({ message: `refs/pendulum-launch/${N}/work-book-${claim}`, author: { name: "Pendulum", email: "pendulum@users.noreply.github.com", date: new Date().toISOString() } }) });
  assert.ok(!second.asked.some((s) => s.write), "a second booker writes nothing");
  assert.deepEqual((await stepsOf(vendorSteps({ ...args, record: { ...rec, claim: "c1" } }), (s) => {
    throw noAnswer(s);
  })).asked, [], "a record with no stage claim: the usage record only");
  const unbased = await stepsOf(vendorSteps(args), inOrder({ comments: [[progress]], base: BASE, commit: { sha: "c1" }, create: {}, comment: {} }, kind));
  assert.deepEqual(unbased.asked.map(kind), ["comments", "base", "commit", "create", "comment"], "the lock's base read when the caller has none");
});
