import "./temp.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { commandsDigest } from "../scripts/lib/commands-resume.mjs";
import { installEnd } from "../scripts/lib/continue.mjs";
import { mergeInstallers, workInstall, workSetup } from "../scripts/worker.mjs";

const failure = { ok: false, reason: "dependencies", missing: [], output: "", repairs: 1, code: 1 };
function stage() {
  const calls = [];
  const job = { issue: 7, deadlineAt: Infinity, inputs: { setup: "prepare", install: "fetch" } };
  const st = { access: {}, checkout: tmpdir(), progress: async (_line, step) => { calls.push(step); } };
  const tree = { rebase: { mode: false }, childBase: {}, outbox: {}, defaultBranch: "main", first: false };
  const on = {
    listComments: async () => [],
    installDeps: async () => failure,
    block: async (fields) => { calls.push(fields); return { exit: "blocked", reason: fields.reason }; },
    finish: async (exit, reason) => { calls.push([exit, reason]); },
  };
  return { calls, job, st, tree, on };
}

test("failed work setup blocks with the command digest and finishes with the same reason", async () => {
  const { calls, job, st, tree, on } = stage();
  const reason = "prepare";
  on.runSetup = async () => ({ ok: false, reason });
  assert.equal(await workSetup(job, st, tree, on), null);
  assert.equal(calls[0].step, "setup");
  assert.deepEqual(calls.slice(1), [{ reason, cause: "setup", commands: commandsDigest(job.inputs), stage: "setup" }, ["blocked", reason]]);
  assert.deepEqual(tree.childBase, {});
});

test("setup passes its environment to the install and allows only the written keys", async () => {
  const { calls, job, st, tree, on } = stage();
  on.runSetup = async ({ tree: dir }) => { assert.equal(dir, st.checkout); return { ok: true }; };
  on.runnerFileEnv = () => ({ BUILD: "yes" });
  on.allowAgentEnv = (keys) => { calls.push(keys); };
  const result = await workSetup(job, st, tree, on);
  assert.equal(result.first, false);
  assert.deepEqual(tree.childBase, { BUILD: "yes" });
  assert.ok(Number.isFinite(calls[0].end));
  assert.deepEqual(calls[1], ["BUILD"]);
});

test("#1933 local work waits for a missing setup script before installing on the merge", async () => {
  const { job, st, tree, on } = stage();
  const ran = [];
  tree.rebase.scripts = { setup: true };
  let head = "branch";
  on.runSetup = async () => { ran.push(head); return { ok: true }; };
  on.runnerFileEnv = () => ({});
  on.allowAgentEnv = () => {};
  on.installDeps = async () => { ran.push(job.inputs.install); return { ok: true }; };
  const setup = await workSetup(job, st, tree, on);
  const install = await workInstall(job, st, { ...tree, ...setup }, on);
  head = "merged";
  await mergeInstallers(job, st, { ...tree, ...setup, ...install }, on).installOnMerge();
  assert.deepEqual(ran, ["merged", job.inputs.install]);
});

test("a failed work install blocks before passing the checkout to the harness", async () => {
  const { calls, job, st, tree, on } = stage();
  assert.equal(await workInstall(job, st, tree, on), null);
  assert.ok(Number.isFinite(calls[0].end));
  assert.deepEqual(calls.slice(1), [{ reason: failure.reason, cause: "setup", commands: commandsDigest(job.inputs), stage: "install" }, ["blocked", failure.reason]]);
});

test("a continued checkout hands on its failed install note and scratch settings", async () => {
  const { calls, job, st, tree, on } = stage();
  const result = await workInstall(job, st, { ...tree, continued: { continue: true } }, on);
  assert.equal(result.installTree, st.checkout);
  assert.equal(result.install, job.inputs.install);
  assert.equal(result.scratch.install, result.install);
  assert.equal(result.scratch.continued, true);
  assert.equal(result.scratch.follow.installTree, st.checkout);
  assert.equal(result.deferredInstall, false);
  assert.equal(result.installNote, installEnd(failure, { command: result.install, continued: true }).note);
  assert.equal(calls[1].installFailed, true);
});

test("a pending merge defers a failed install and puts the checkout on its draft afterwards", async () => {
  const { calls, job, st, tree, on } = stage();
  const firstDraft = { sha: "abc" };
  tree.outbox.putOnDraft = async (draft) => { calls.push(draft); return { code: 0, error: "", warning: "" }; };
  const result = await workInstall(job, st, { ...tree, firstDraft }, on);
  assert.equal(result.installTree, st.checkout);
  assert.equal(result.deferredInstall, true);
  assert.equal(result.installNote, "");
  assert.equal(result.scratch.continued, false);
  assert.ok(Number.isFinite(calls[0].end));
  assert.equal(calls[1], firstDraft);
});
