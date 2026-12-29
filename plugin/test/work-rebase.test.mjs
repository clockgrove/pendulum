import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { prNotes, setSelf } from "../scripts/lib/logic.mjs";
import { rebaseNotice } from "../scripts/lib/session.mjs";
import { pushUpdate } from "../scripts/lib/update.mjs";
import { workRebase, workResume, workSendBack } from "../scripts/worker.mjs";

const job = { repo: { full: "o/r" }, issue: 7, inputs: { harness: "codex" } };
const openPr = { number: 8, head: { sha: "abc" }, mergeable_state: "dirty" };
const draft = { from: "abc", onto: "def", handover: [], person: [], conflicts: ["src/a"] };
const clean = { sha: "fed", how: "rebase", draft: null };
const protectedDraft = { ...draft, handover: [".github/a"] };

function stage() {
  const calls = [];
  const progress = {
    self: async () => { setSelf("bot"); return "bot"; },
    rebaseStage: () => { calls.push("rebase"); },
    kindPending: (pending) => { calls.push(pending); },
  };
  const st = { pr: openPr, progress, rebaseStage: null };
  const outbox = { base: "aaa", carried: async () => null, behind: async () => 1, updateOwed: async () => true };
  const tree = { outbox, branch: "pendulum/7", defaultBranch: "main", preparing: { end: () => { calls.push("end"); } }, aheadNow: () => null, planned: { state: "same" }, resumed: true };
  const on = {
    listComments: async () => [{ user: { login: "bot" }, body: rebaseNotice(job.issue, openPr) }],
    moveRecorder: ({ waited, prOf }) => async () => { calls.push([prOf(), waited()?.on]); },
    pushUpdate,
    handoverRebase: async (_repo, _issue, { paths }) => { calls.push(paths); return true; },
    block: async (fields) => { calls.push(fields); return { exit: fields.exit ?? "blocked", reason: fields.reason }; },
    finish: async (exit, reason) => { calls.push([exit, reason]); },
    installPlugin: async () => { calls.push("plugin"); return []; },
    holdIfStopped: async () => { calls.push("hold"); },
  };
  return { calls, st, tree, on, outbox };
}

test("unread blockers skip before the branch moves", async () => {
  const { st, tree, calls, on, outbox } = stage();
  outbox.carried = async () => "abc";
  assert.equal(await workRebase(job, st, { ...tree, relationsUnread: true }, on), null);
  assert.equal(st.rebaseStage, null);
  assert.deepEqual(calls, ["end", ["skipped", calls[1][1]]]);
});

test("ambiguous built-ahead history ends checkout and blocks the rebase", async () => {
  const { st, tree, calls, on, outbox } = stage();
  outbox.carried = async () => "abc";
  outbox.builtOnUnsure = async () => true;
  assert.equal(await workRebase(job, st, tree, on), null);
  assert.equal(st.rebaseStage, null);
  assert.equal(calls[1].stage, "rebase");
  assert.equal(calls[1].cause, "work");
  assert.deepEqual(calls, ["end", calls[1], ["blocked", calls[1].reason]]);
});

async function sent(up) {
  const s = stage();
  s.tree.openPr = openPr;
  s.outbox.update = async () => { s.calls.push("update"); return up; };
  const update = await workRebase(job, s.st, s.tree, s.on);
  assert.equal(update.sentBack, true);
  assert.equal(update.prComments.length, 1);
  assert.equal(update.since, null);
  assert.equal(update.rebase.mode, false);
  assert.equal(update.regenerateAt(), s.outbox.base);
  assert.equal(update.regeneration, null);
  return { ...s, update };
}

function refuse(outbox) {
  outbox.push = async () => {
    Object.assign(outbox, { failed: true, error: "refused", errorCause: "work" });
    return false;
  };
}

test("a refused send-back push ends before the rebase card", async () => {
  const { st, tree, calls, on, outbox, update } = await sent(clean);
  refuse(outbox);
  assert.equal(await workSendBack(job, st, { ...tree, ...update }, on), null);
  assert.equal(update.rebase.mode, true);
  assert.equal(update.rebase.rebasedTo, clean.sha);
  assert.equal(st.rebaseStage, null);
  assert.equal(calls[1].stage, "rebase");
  assert.deepEqual(calls, ["update", calls[1], ["blocked", calls[1].reason]]);
});

test("a protected send-back conflict posts the hand-over before blocking", async () => {
  const { st, tree, calls, on, update } = await sent({ sha: null, draft: protectedDraft });
  assert.equal(await workSendBack(job, st, { ...tree, ...update }, on), null);
  assert.deepEqual(st.rebaseStage, { conflict: true, restack: false });
  assert.equal(update.rebase.draft, null);
  assert.equal(calls[3].cause, "work");
  assert.equal(calls[3].stage, "rebase");
  assert.deepEqual(calls, ["update", "rebase", protectedDraft.handover, calls[3], ["blocked", calls[3].reason]]);
});

test("a send-back records the draft after updating and its early callbacks see the new mode, base and PR", async () => {
  const { st, tree, calls, on, outbox, update } = await sent({ sha: null, draft });
  on.recordOnPr = async (_repo, number, issue, body) => {
    const comment = { id: 1, body };
    const [note] = prNotes([comment], issue, "onto");
    calls.push([number, note.key, note.data.files]);
    return comment;
  };
  await outbox.onMoved();
  assert.equal(await workSendBack(job, st, { ...tree, ...update }, on), true);
  assert.deepEqual(st.rebaseStage, { conflict: true, restack: false });
  assert.equal(update.rebase.draft, draft);
  assert.deepEqual(update.rebase.onto, { from: draft.from, base: draft.onto, files: draft.conflicts });
  assert.equal(update.regenerateAt(), draft.onto);
  st.pr = { number: 9 };
  await outbox.onMoved();
  assert.deepEqual(calls, [[8, undefined], "update", "rebase", [8, "abc:def", draft.conflicts], [9, "conflict"]]);
});

test("a clean send-back lands the branch after pushing and carries the new head", async () => {
  const { st, tree, calls, on, outbox } = stage();
  outbox.carried = async () => "bbb";
  outbox.builtOnUnsure = async () => false;
  outbox.update = async () => clean;
  outbox.push = async ({ sha }) => { calls.push(sha); return true; };
  outbox.putOnFromMirror = async (name, head) => { calls.push([name, head]); return { code: 0, error: "", warning: "" }; };
  const aheadPhase = async (phase, how) => { calls.push([phase, how]); };
  const update = await workRebase(job, st, { ...tree, openPr, aheadPhase }, on);
  assert.equal(await workSendBack(job, st, { ...tree, openPr, ...update }, on), true);
  assert.equal(update.rebase.rebasedTo, clean.sha);
  assert.equal(update.rebase.conflict, false);
  assert.deepEqual(st.rebaseStage, { conflict: false, restack: true });
  assert.deepEqual(calls, [clean.sha, ["rebased", clean.sha], ["landed", clean.how], "rebase"]);
});

test("a refused work update stops before the plugin is installed", async () => {
  const { st, tree, calls, on, outbox } = stage();
  const update = await workRebase(job, st, tree, on);
  refuse(outbox);
  outbox.update = async () => clean;
  assert.equal(await workResume(job, st, { ...tree, ...update }, on), null);
  assert.equal(st.rebaseStage, null);
  assert.equal(calls[0].stage, "rebase");
  assert.deepEqual(calls, [calls[0], ["blocked", calls[0].reason]]);
});

test("a protected work update hands over and stops before installing", async () => {
  const { st, tree, calls, on, outbox } = stage();
  const update = await workRebase(job, st, tree, on);
  outbox.update = async () => ({ sha: null, draft: protectedDraft });
  assert.equal(await workResume(job, st, { ...tree, ...update }, on), null);
  assert.equal(update.rebase.firstDraft, null);
  assert.equal(st.rebaseStage, null);
  assert.equal(calls[1].stage, "rebase");
  assert.deepEqual(calls, [protectedDraft.handover, calls[1], ["blocked", calls[1].reason]]);
});

test("a work update hands its first draft on after the mirror rules out a send-back", async () => {
  const { st, tree, calls, on, outbox } = stage();
  const update = await workRebase(job, st, tree, on);
  outbox.update = async () => ({ sha: null, draft });
  assert.equal(await workSendBack(job, st, { ...tree, ...update }, on), true);
  const result = await workResume(job, st, { ...tree, ...update }, on);
  assert.equal(result.recovered, null);
  assert.equal(update.rebase.firstDraft, draft);
  assert.equal(st.rebaseStage, null);
  assert.deepEqual(calls, [false, "plugin", "hold"]);
});

test("an interrupted source reaches the checkout before the plugin and is returned for the prompt", async () => {
  const { st, tree, calls, on, outbox } = stage();
  const update = await workRebase(job, st, tree, on);
  const source = { head: "abc", tree: "def" };
  outbox.putOnFromMirror = async (name, head) => { calls.push([name, head]); return { code: 0, error: "", warning: "" }; };
  const result = await workResume(job, st, { ...tree, ...update, entry: { source } }, on);
  assert.equal(result.recovered, source);
  assert.equal(st.rebaseStage, null);
  assert.deepEqual(calls, [["qualification-source", source.head], "plugin", "hold"]);
});
