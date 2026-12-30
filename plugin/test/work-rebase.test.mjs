import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { prNotes, setSelf } from "../scripts/lib/logic.mjs";
import { rebaseNotice, validationLoop } from "../scripts/lib/session.mjs";
import { pushUpdate } from "../scripts/lib/update.mjs";
import { mergeInstallers, workConflict, workRebase, workResolution, workResume, workSendBack } from "../scripts/worker.mjs";

const job = { repo: { full: "o/r" }, issue: 7, inputs: { harness: "codex" } };
const openPr = { number: 8, head: { sha: "abc" }, mergeable_state: "dirty" };
const draft = { from: "abc", onto: "def", handover: [], person: [], conflicts: ["src/a"], stages: new Map([["src/a", {}]]) };
const clean = { sha: "fed", how: "rebase", draft: null };
const protectedDraft = { ...draft, handover: [".github/a"] };

test("validation continues on the head the conflict pass pushed", async () => {
  let head = draft.from;
  const onConflict = async () => {
    head = "fed";
    return { resolved: true };
  };
  const validate = () => head === draft.from
    ? { conflict: true, passes: 1, usage: [] }
    : { green: true, sha: head, passes: 1, usage: [] };
  const v = await validationLoop({ onConflict }, validate);
  assert.deepEqual([v.green, v.sha, v.passes], [true, "fed", 2]);
});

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

test("a conflict appearing during local checks interrupts hand-off on that head", async () => {
  const handOff = () => ({ handedOff: openPr.head.sha, usage: [], passes: 1 });
  const result = await validationLoop({ readPr: async () => openPr, onConflict: async () => ({ finished: true }) }, handOff);
  assert.equal(result.finished, true);
});

test("without CI checks the conflict pass sees the pushed fix", async () => {
  let head = openPr.head.sha;
  const outbox = { expected: () => head, push: async () => { head = "fixed"; return true; } };
  const readPr = async () => ({ ...openPr, head: { sha: head } });
  const onConflict = async () => ({ finished: true, sha: outbox.expected() });
  const result = await validationLoop({ outbox, readPr, onConflict }, () => ({ green: true, usage: [{}], passes: 2 }));
  assert.equal(result.sha, "fixed");
});

test("#1933 work merges for a new validation script and hands a clash to its first conflict pass", async () => {
  const { st, tree, on, outbox } = stage();
  const work = { ...job, inputs: { ...job.inputs, validation: ["npm run verify"] } };
  outbox.expected = () => draft.from;
  outbox.trunk = outbox.base;
  outbox.treeIo = (rev) => ({ read: (path) => path === "package.json" ? JSON.stringify({ scripts: rev === outbox.trunk ? { verify: "true" } : {} }) : null });
  outbox.update = async (_, options) => options?.mergeOnly ? { draft } : clean;
  on.pushUpdate = async () => ({ updated: clean });
  outbox.head = clean.sha;
  const update = await workRebase(work, st, tree, on);
  await workResume(work, st, { ...tree, ...update }, on);
  assert.equal(update.rebase.firstDraft, draft);
});

test("#1933 a first run without the script on the default branch stops before work", async () => {
  const { st, tree, on, outbox, calls } = stage();
  outbox.expected = () => null;
  outbox.trunk = outbox.base;
  outbox.treeIo = () => ({ read: (path) => path === "package.json" ? "{}" : null });
  const work = { ...job, inputs: { ...job.inputs, validation: ["pnpm run verify"] } };
  const result = await workRebase(work, st, tree, on);
  assert.equal(result, null);
  assert.equal(calls[0].cause, "setup");
});

test("#1933 a paused pass on the pushed head takes the merge before continuing", async () => {
  const { st, tree, on, outbox } = stage();
  const work = { ...job, inputs: { ...job.inputs, validation: ["pnpm --filter lib run verify"] } };
  outbox.head = draft.from;
  outbox.trunk = outbox.base;
  outbox.expected = () => outbox.head;
  outbox.treeIo = (rev) => {
    const files = {
      "pnpm-workspace.yaml": "packages: ['modules/*']",
      "modules/lib/package.json": JSON.stringify({ name: "lib", scripts: rev === draft.from ? {} : { verify: "true" } }),
    };
    return { list: () => ["modules/lib/package.json"], read: (path) => files[path] ?? null };
  };
  outbox.passRefs = () => ({ head: outbox.head });
  outbox.refresh = () => outbox.base;
  outbox.agentGit = outbox.git = async () => ({ code: 0, stdout: "" });
  outbox.update = () => ({ sha: clean.sha, how: "merge" });
  on.pushUpdate = async (_, up) => { outbox.head = up.sha; return { updated: up }; };
  const update = await workRebase(work, st, tree, on);
  await workResume(work, st, { ...tree, ...update, continued: {} }, on);
  assert.equal(outbox.head, clean.sha);
});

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

async function validating() {
  const { st, tree, outbox, on } = stage();
  const notes = [];
  const installs = [];
  let head = draft.from;
  outbox.start = head;
  outbox.taken = [];
  outbox.expected = () => head;
  outbox.passRefs = async () => ({ head });
  outbox.agentGit = async () => ({ code: 0, stdout: "" });
  outbox.refresh = async () => draft.onto;
  outbox.update = async () => ({ draft: { ...draft, from: head } });
  outbox.putOnDraft = async () => ({ code: 0 });
  outbox.push = async () => { head += "a"; return true; };
  const update = await workRebase(job, st, tree, on);
  const install = mergeInstallers({ inputs: { install: "fetch" }, deadlineAt: Infinity }, { progress: async () => {} }, { install: "fetch" }, {
    installDeps: async () => { installs.push(update.regenerateAt()); return { ok: true }; },
  });
  const actions = {
    ...install,
    recordOnPr: async (_repo, _number, issue, body) => notes.push(...prNotes([{ body }], issue, "onto")),
    stopped: () => null,
    resolve: async () => { await install.mergeInstall(); return ""; },
  };
  const onConflict = (d) => workConflict(job, st, { ...tree, ...update }, actions, d);
  return { st, outbox, update, onConflict, notes, installs };
}

test("validation leaves a repeated conflict on the same base to the dispatcher", async () => {
  const { onConflict, notes } = await validating();
  const validate = () => ({ conflict: notes.length <= 1, passes: 1, usage: [] });
  const v = await validationLoop({ onConflict }, validate);
  assert.deepEqual([v.conflict, v.passes, notes.map((n) => n.key)], [true, 2, ["abc:def"]]);
});

test("each resolution installs once and regenerates against its own base", async () => {
  const { onConflict, installs, outbox } = await validating();
  await onConflict();
  await onConflict({ ...draft, from: outbox.expected(), onto: "fed" });
  assert.deepEqual(installs, [draft.onto, "fed"]);
});

test("a rebase reports the whole resolution even when another merge changed its latest base", async () => {
  const { st, outbox, update, onConflict, notes } = await validating();
  update.rebase.mode = true;
  st.rebaseStage = { conflict: true };
  await onConflict();
  const from = outbox.expected();
  await onConflict({ ...draft, from, onto: "fed" });
  assert.deepEqual(notes.map((n) => n.key), ["abc:def", `${from}:fed`]);
  assert.deepEqual(workResolution(update.rebase, outbox, outbox.expected()), { from: draft.from, to: outbox.expected() });
});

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
