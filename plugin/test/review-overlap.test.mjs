// #312: the reviewer starts on the pushed head while its first required-check run is still going. The worker hands its
// head off without waiting for the checks; the review stage waits for them beside the reviewer, and a red found then is
// held for the answer pass, which takes it with the reviewer's comments. A head known red before the reviewer starts
// gets its fix passes first, as before.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { relabelSteps } from "../scripts/lib/labels.mjs";
import { REVIEW_LABEL, setSelf } from "../scripts/lib/logic.mjs";
import { handedOffMarker, headMarksOf, probeDeferral, redLines, validatedMarker, validationLoop } from "../scripts/lib/session.mjs";
import { answerPrompt, judgeBesideValidation, parkOnChecks, reviewOverlap, validatedSteps } from "../scripts/review.mjs";
import { refusal, runSteps } from "./fixtures/review-steps.mjs";

const SHA = "a".repeat(40);
const failingLog = ["##[group]Run npm test", "not ok 1 - adds", "  AssertionError [ERR_ASSERTION]: 2 == 3", "##[error]Process completed with exit code 1."].join("\n");
const going = { id: 41, name: "quality", status: "in_progress", conclusion: null };
const held = { sha: SHA, failures: [{ command: "CI job quality", code: 1, output: failingLog }] };

/**
 * The pre-review pass as reviewOverlap runs it beside the reviewer (review.mjs: validationLoop, whose own readings, lines
 * and fix passes fix-progress.test.mjs covers): its first reading finds a check run going (`onRead`); once `ended` (a
 * promise) settles, the checks are red, and it asks whether that red is held (`holdRed`, each answer in `holds`), says
 * so (`onPhase`) and ends: held, or red with nothing held.
 */
function pass(ended, holds) {
  return async ({ onRead, holdRed, onPhase }) => {
    onRead({ failed: [] }, [going]);
    await ended;
    const hold = holdRed();
    holds.push(hold);
    await onPhase(`pre-review-validation pass 1 red: required checks quality on aaaaaaa${hold ? `; ${hold}` : ""}`);
    return hold ? { green: false, usage: [], held } : { green: false, usage: [] };
  };
}
const gate = () => {
  let open;
  return { ended: new Promise((r) => (open = r)), open: () => open() };
};

test("reviewOverlap: the reviewer starts at the first reading; a red found while it runs is held for the answer pass, no fix pass, and the lines say so", async () => {
  const lines = [];
  const progress = async (l) => lines.push(l);
  const holds = [];
  const g = gate();
  const o = reviewOverlap({ run: pass(g.ended, holds), progress, head: () => SHA });
  assert.equal(await o.beside(), true, "pending at the first reading: the reviewer starts");
  await progress(`reviewer m${o.besideText()}`);
  // The checks end red while the reviewer still runs; then the reviewer ends.
  g.open();
  const r = await o.done;
  assert.equal(await o.reviewerDone(), r);
  assert.deepEqual(holds, ["handed to the answer pass with the review"], "held for the answer pass: no fix pass");
  assert.equal(r.held.sha, SHA);
  // The answer pass's prompt carries it beside the comments, its whole output in $PENDULUM_IN/checks/.
  const prompt = answerPrompt({ taskCard: "CARD", prNumber: 5, comments: [{ id: 1, path: "a.js", line: 2, body: "acceptance 1: x" }], red: { sha: r.held.sha, lines: redLines(r.held) } });
  assert.match(prompt, /handle each comment once[\s\S]*Pendulum's validation found the required checks red on the head the reviewer read \(aaaaaaa\)\. Fix that cause in the code too/);
  assert.match(prompt, /## Red required checks\n\nCommand: CI job quality\nExit: 1\nWhole output: \$PENDULUM_IN\/checks\/1-CI-job-quality\.log/);
  // With no comment to answer, the pass is the red's alone.
  const alone = answerPrompt({ taskCard: "CARD", prNumber: 5, comments: [], red: { sha: r.held.sha, lines: redLines(r.held) } });
  assert.match(alone, /^CARD\n\n---\n\nPendulum's validation found the required checks red[^\n]*There are no reviewer comments to answer: write no replies\. Never fetch, pull, rebase or merge/);
  assert.deepEqual(lines, [
    "reviewer m beside the required checks on aaaaaaa",
    "during the reviewer: pre-review-validation pass 1 red: required checks quality on aaaaaaa; handed to the answer pass with the review",
    "required checks on aaaaaaa red while the reviewer runs",
  ]);
  // The reviewer ends first: the wait after it is the checks' alone, and the red is held all the same.
  lines.length = 0;
  holds.length = 0;
  const g2 = gate();
  const o2 = reviewOverlap({ run: pass(g2.ended, holds), progress, head: () => SHA });
  assert.equal(await o2.beside(), true);
  const after = o2.reviewerDone();
  g2.open();
  assert.equal((await after).held.sha, SHA);
  assert.deepEqual(holds, ["handed to the answer pass with the review"]);
  assert.deepEqual(lines, ["waiting for required checks on aaaaaaa after the reviewer", "pre-review-validation pass 1 red: required checks quality on aaaaaaa; handed to the answer pass with the review"]);
  // Red at the first reading: no reviewer beside it, and nothing held for one (its fix passes come first).
  let asked = null;
  const red = reviewOverlap({ run: async ({ onRead, holdRed }) => (onRead({ failed: [going] }, [going]), (asked = holdRed()), { green: false, usage: [] }), progress, head: () => SHA });
  assert.equal(await red.beside(), false);
  assert.equal(asked, false);
});

test("#700: the answer pass starts when the reviewer ends, beside the checks still going; a red they show then is left to the validation after it", async () => {
  const lines = [];
  const progress = async (l) => lines.push(l);
  const holds = [];
  const g = gate();
  const o = reviewOverlap({ run: pass(g.ended, holds), progress, head: () => SHA });
  assert.equal(await o.beside(), true);
  await progress(`reviewer m${o.besideText()}`);
  // The reviewer ends with the checks still going: nothing waits for them before the answer pass starts.
  o.now(null);
  assert.equal(o.settled(), false);
  assert.equal(o.now("answer pass"), true);
  await progress(`answer pass: 3 comment(s)${o.besideText()}`);
  g.open();
  const r = await o.done;
  assert.equal(r.held.sha, SHA, "no fix pass beside the answer pass: the validation after it takes the red");
  assert.deepEqual(holds, ["left to the validation after the answer pass"]);
  assert.deepEqual(lines, [
    "reviewer m beside the required checks on aaaaaaa",
    "answer pass: 3 comment(s) beside the required checks on aaaaaaa",
    "during the answer pass: pre-review-validation pass 1 red: required checks quality on aaaaaaa; left to the validation after the answer pass",
    "required checks on aaaaaaa red while the answer pass runs",
  ]);
  // Settled before the answer pass: it starts with nothing beside it.
  assert.equal(o.now("answer pass"), false);
  assert.equal(o.besideText(), "");
});

test("headMarks: the worker's hand-off marker and the validated marker are read from Pendulum's own comments only", () => {
  setSelf("pendulum-app[bot]");
  try {
    const ours = (id, body) => ({ id, user: { login: "pendulum-app[bot]" }, body });
    assert.deepEqual(headMarksOf([], 4, SHA), { validated: false, handedOff: false, noProgress: false, comments: [] });
    const comments = [ours(1, `${handedOffMarker(4, SHA)}\nPendulum: aaaaaaa goes to the review.`)];
    const marks = headMarksOf(comments, 4, SHA);
    assert.deepEqual([marks.validated, marks.handedOff], [false, true]);
    // The list read comes back too, for the PR's other records (the covered head, #350).
    assert.equal(marks.comments, comments);
    comments.push({ id: 9, user: { login: "stranger" }, author_association: "NONE", body: validatedMarker(4, SHA) });
    assert.equal(headMarksOf(comments, 4, SHA).validated, false, "a pasted marker counts for nothing");
    comments.push(ours(10, validatedMarker(4, SHA)));
    assert.equal(headMarksOf(comments, 4, SHA).validated, true);
    assert.deepEqual([headMarksOf(comments, 4, "b".repeat(40)).validated, headMarksOf(comments, 4, "b".repeat(40)).handedOff], [false, false], "another head");
    assert.equal(headMarksOf(comments, 5, SHA).validated, false, "another Objective's");
  } finally {
    setSelf(null);
  }
});

test("reviewOverlap: a pass that ends the stage while the reviewer runs aborts the reviewer; one that throws is no unhandled rejection", async () => {
  // The PR started conflicting during the wait: the pass ends the stage, and the reviewer's calls are ended.
  const g = gate();
  const o = reviewOverlap({ run: async ({ onRead }) => (onRead({ failed: [] }, [going]), await g.ended, { green: false, conflict: true, usage: [] }), progress: async () => {}, head: () => SHA });
  assert.equal(await o.beside(), true);
  assert.equal(o.signal.aborted, false);
  g.open();
  assert.equal((await o.done).conflict, true);
  assert.equal(o.signal.aborted, true, "the reviewer's calls are ended");
  assert.equal(o.ends(), true);
  // Green or a held red ends nothing.
  for (const end of [{ green: true, usage: [] }, { green: false, usage: [], held }]) {
    const g2 = gate();
    const quiet = reviewOverlap({ run: async ({ onRead }) => (onRead({ failed: [] }, [going]), await g2.ended, end), progress: async () => {}, head: () => SHA });
    assert.equal(await quiet.beside(), true);
    g2.open();
    await quiet.done;
    assert.deepEqual([quiet.signal.aborted, quiet.ends()], [false, false]);
  }
  // A pass that throws while the reviewer runs: no unhandled rejection; the reviewer is ended and the error read after.
  let fail;
  const t = reviewOverlap({ run: ({ onRead }) => new Promise((_, rej) => { onRead({ failed: [] }, [{ id: 1 }]); fail = rej; }), progress: async () => {}, head: () => SHA });
  assert.equal(await t.beside(), true);
  let seen = null;
  const on = (e) => (seen = e);
  process.on("unhandledRejection", on);
  fail(new Error("GitHub 502 while waiting"));
  await new Promise((r) => setImmediate(r));
  process.off("unhandledRejection", on);
  assert.equal(seen, null);
  assert.equal(t.signal.aborted, true);
  await assert.rejects(t.reviewerDone(), /GitHub 502/);
});

test("validatedOn: the validated marker goes on the head the checks were green on; a head that moved meanwhile gets no marker and the review again", async () => {
  const same = await runSteps(validatedSteps({ prNumber: 5, sha: SHA }), { pr: { number: 5, head: { sha: SHA } } });
  assert.equal(same.result.moved, "");
  assert.deepEqual(same.names, ["pr", "validated"]);
  const pr = { number: 5, labels: [{ name: REVIEW_LABEL }], head: { sha: "b".repeat(40) } };
  const moved = await runSteps(validatedSteps({ prNumber: 5, sha: SHA }), { pr });
  assert.match(moved.result.moved, /^PR #5's head moved to bbbbbbb while aaaaaaa was validated; the review runs again on the new head$/);
  assert.deepEqual(moved.names, ["pr", "unlabel", "label"], "no marker; the review label off and on again");
  // A label that will not come off is no matter: adding it starts the review again.
  const stuck = await runSteps(validatedSteps({ prNumber: 5, sha: SHA }), { pr, unlabel: refusal(404) });
  assert.deepEqual(stuck.names, ["pr", "unlabel", "label"]);
});

test("#910 reviewOverlap: the reviewer starts at the first reading even before any check run exists on the head", { timeout: 5_000 }, async () => {
  const g = gate();
  const o = reviewOverlap({
    run: async ({ onRead }) => {
      onRead({ failed: [] }, []);
      await g.ended;
      return { green: true, usage: [] };
    },
    progress: async () => {},
    head: () => SHA,
  });
  assert.equal(await o.beside(), true, "no check run yet, none red: the reviewer starts");
  g.open();
  await o.done;
});

test("#897 a PR's records share one comment of Pendulum's: each head's records and the one mergeable head read back from it", async () => {
  const { mergeableOf, recordsBody } = await import("../scripts/lib/session.mjs");
  const { lastGreenHead } = await import("../scripts/lib/reds.mjs");
  const [h1, h2] = ["1".repeat(40), "2".repeat(40)];
  setSelf("pendulum-app[bot]");
  try {
    let body = "";
    for (const [line, replace] of [
      [`<!-- pendulum:7:handed-off:${h1} --> handed off`],
      [`<!-- pendulum:7:validated:${h1} --> green`],
      [`<!-- pendulum:7:mergeable:${h1} --> mergeable`, "<!-- pendulum:7:mergeable:"],
      [`<!-- pendulum:7:handed-off:${h2} --> handed off`],
      [`<!-- pendulum:7:mergeable:${h2} --> mergeable`, "<!-- pendulum:7:mergeable:"],
    ])
      body = recordsBody(body, 7, line, { replace }) ?? body;
    assert.equal(recordsBody(body, 7, `<!-- pendulum:7:handed-off:${h2} --> handed off`), null, "a record already there is not written again");
    const comments = [{ id: 1, body, user: { login: "pendulum-app[bot]", type: "Bot" }, author_association: "NONE", created_at: "2026-12-10T00:00:00Z" }];
    assert.deepEqual([headMarksOf(comments, 7, h1).validated, headMarksOf(comments, 7, h2).handedOff, headMarksOf(comments, 7, h2).validated], [true, true, false]);
    assert.equal(mergeableOf(comments, 7), h2, "the newest mergeable head replaced the first");
    assert.equal(lastGreenHead(comments, 7), h1);
  } finally {
    setSelf(null);
  }
});

test("#908: reviewOverlap reads as only waiting once its pass waits for the head's required checks, and not while it runs its commands", async () => {
  const g = gate();
  let wait;
  const waited = new Promise((r) => (wait = r));
  let inWait;
  const waiting = new Promise((r) => (inWait = r));
  const run = async ({ onRead, onPhase }) => {
    onRead({ failed: [] }, [going]);
    await onPhase("validation pass 1 (required checks)", { step: "ci", begin: true, sha: SHA });
    wait();
    await g.ended;
    await onPhase(`waiting for required checks (quality) on ${SHA.slice(0, 7)}`, { step: "ci", sha: SHA, wait: true });
    inWait();
    await new Promise(() => {});
  };
  const o = reviewOverlap({ run, progress: async () => {}, head: () => SHA });
  await o.beside();
  await waited;
  const before = o.waiting();
  g.open();
  await waiting;
  assert.deepEqual([before, o.waiting()], [false, true]);
  o.stop();
});

test("#1801: a review done but for its checks says so until they end, and leaves a wait that took its time, never its own work", async () => {
  const at = async (steps) => {
    const g = gate();
    const said = [];
    let leave;
    const leaveAfter = new Promise((r) => (leave = r));
    let say;
    const run = async ({ onRead, onPhase }) => {
      say = onPhase;
      onRead({ failed: [] }, [going]);
      await onPhase("waiting", { step: "ci", sha: SHA, wait: true });
      await g.ended;
      return { green: true };
    };
    const o = reviewOverlap({ run, progress: async () => {}, head: () => SHA, onIdle: (is) => said.push(is) });
    await o.beside();
    const beside = said.length;
    const done = o.reviewerDone({ leaveAfter });
    await steps({ say: (step) => say("line", step), leave, end: g.open });
    const pre = await done;
    o.stop();
    return [beside, said, pre];
  };
  assert.deepEqual(await at(({ end }) => end()), [0, [true, false], { green: true }]);
  assert.deepEqual(await at(({ leave }) => leave()), [0, [true, false], null]);
  assert.deepEqual(await at(({ say }) => say({ step: "ci", sha: SHA, red: "late-start" })), [0, [true, false], null], "checks that never start are the dispatcher's to wait for");
  assert.deepEqual(await at(async ({ say, end }) => (await say({ step: "ci", sha: SHA, red: "late-start", pathCheck: true }), end())), [0, [true, false], { green: true }]);
  // A path check runs: the stage works, and stays.
  assert.deepEqual(
    await at(async ({ say, leave, end }) => {
      await say({ step: "test" });
      leave();
      await new Promise(setImmediate);
      end();
    }),
    [0, [true, false], { green: true }],
  );
});

test("#908: a review stage with something to answer never ends waiting on its checks, whatever its budget: a spent cap is its Block", () => {
  assert.equal(parkOnChecks({ heldRed: null, answer: true, waiting: true }), false);
});

test("#1525: the finding check judges beside the wait for the required checks; a held red's fix pass runs after it, and its commits get the judging again", async () => {
  const order = [];
  let head = "h1";
  let release;
  const checks = new Promise((r) => (release = r));
  const validate = async (more, opts) => {
    if (opts.beside) {
      order.push("wait");
      assert.equal(typeof more.holdRed(), "string");
      // The regeneration check runs in the checkout before the checks are read: no named test beside it.
      await new Promise(setImmediate);
      assert.deepEqual(order, ["wait"]);
      more.onRead();
      await checks;
      return { green: false, held: { sha: head }, passes: 1, usage: [{ usd: 0.1 }] };
    }
    order.push("fix");
    head = "h2";
    return { green: true, passes: 1, usage: [{ usd: 1 }] };
  };
  const judge = async () => {
    order.push("judge");
    release();
    return { head, handover: null, judged: { answered: [] } };
  };
  const out = await judgeBesideValidation({ validate, judge, now: async () => ({ head, handover: null }) });
  assert.deepEqual(order, ["wait", "judge", "fix"]);
  assert.deepEqual({ green: out.validation.green, passes: out.validation.passes, usage: out.validation.usage.length, judged: out.judged }, { green: true, passes: 1, usage: 2, judged: null });
  // The real loop: the red the wait held is no red the stage has seen, so the validation after the judging reads it as a
  // first red, and triage still puts its default branch's probe off past that red's first fix pass (#862).
  const work = mkdtempSync(join(tmpdir(), "held-red-"));
  try {
    execFileSync("git", ["-C", work, "init", "-q"]);
    execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "base"]);
    const command = "exit 1";
    const check = { judge: async () => null, seen: [], probes: new Map() };
    const r = await validationLoop({ checkout: work, commands: [command], harness: "codex", model: "m", maxUsd: 0, session: { id: null, canResume: false }, taskCard: "card", env: process.env, deadlineAt: Date.now() + 60_000, eventsFile: join(work, "events.jsonl"), progressCheck: check, holdRed: () => "left to the validation after the finding check" });
    const deferred = await probeDeferral({ run: { name: command }, seen: [null, ...check.seen], ask: async () => ({ ok: false, why: "the change's own" }) });
    assert.deepEqual([r.held?.command, check.seen.length, deferred], [command, 0, "the change's own"]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("#1925: a PR refused while recording the answer's validation cannot go on to a conflict pass", async () => {
  const st = {};
  const { validation } = await judgeBesideValidation({
    st, validate: () => ({ conflict: true }),
    recordValidation: () => { st.publishRefused = "closes 12"; },
    onConflict: () => ({ finished: true }),
  });
  assert.deepEqual(validation, { conflict: true });
});

test("a stale conflict that interrupted checks still owes their result", async () => {
  const checks = [{ conflict: true }, { green: true }];
  const { validation } = await judgeBesideValidation({ validate: () => checks.shift(), onConflict: () => ({ current: true }) });
  assert.equal(validation.green, true);
});

test("a conflict after an answer waits for the finding check, then validates the resolution and discards the old verdict", async () => {
  const draft = { from: "answer", onto: "base" };
  let head = draft.from;
  const started = gate();
  let reading = false;
  const validate = async ({ onRead }, { beside }) => {
    if (!beside) return { green: true, sha: head };
    onRead();
    await started.ended;
    return { green: false, conflict: true, draft };
  };
  const judge = async (headGreen) => {
    reading = true;
    started.open();
    await headGreen();
    reading = false;
    return { head };
  };
  const onConflict = async (seen) => {
    assert.equal(reading, false);
    assert.equal(seen, draft);
    head = "merge";
    return { resolved: true };
  };
  const { validation, judged } = await judgeBesideValidation({ validate, judge, onConflict, now: () => ({ head }) });
  assert.deepEqual([validation.green, validation.sha, judged], [true, "merge", null]);
});

test("a review needs an add and only removes a trigger already present", () => {
  assert.deepEqual([...relabelSteps([])].map((s) => s.write), ["label"]);
  assert.deepEqual([...relabelSteps([{ name: REVIEW_LABEL }])].map((s) => s.write), ["unlabel", "label"]);
});

test("a review clears a possible trigger when the label list is unknown", () => {
  assert.deepEqual([...relabelSteps(undefined)].map((s) => s.write), ["unlabel", "label"]);
});

test("a review stops when removing its trigger fails with a non-404", async () => {
  const denied = refusal(403);
  await assert.rejects(runSteps(relabelSteps([REVIEW_LABEL]), { unlabel: denied }), (e) => e === denied);
});
