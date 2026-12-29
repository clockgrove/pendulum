import "./temp.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { commitAuthor } from "../scripts/lib/session.mjs";
import { workBranch, workCheckout, workLfs } from "../scripts/worker.mjs";

const job = { repo: { full: "o/r" }, issue: 7, tmp: { agent: tmpdir(), pendulum: tmpdir() }, keeper: {}, inputs: { harness: "codex" }, usageDir: tmpdir(), deadlineAt: Infinity };
const branchSet = { setup: null, install: null, validation: null, taken: [], unrun: [] };
const identity = { login: "bot", id: 42 };
const error = (code) => Object.assign(new Error(code), { code });

function stage() {
  const calls = [];
  const st = { access: {}, checkout: tmpdir(), pr: { number: 8 }, progress: { kindPending: () => { calls.push("pending"); } } };
  const outbox = { base: "abc", resumed: true, expected: () => "def", feed: async () => { calls.push("feed"); return "abc"; } };
  const preparing = { step: { checkout: true }, onProgress: () => {}, end: () => { calls.push("end"); } };
  const tree = { outbox, base: outbox.base, resumed: true, branch: "pendulum/7", defaultBranch: "trunk", childBase: {}, preparing };
  const on = {
    checkoutStep: async () => preparing,
    getRepo: async () => ({ default_branch: tree.defaultBranch }),
    gitIdentity: async () => identity,
    openOutbox: async () => outbox,
    branchSettings: async () => branchSet,
    configureGit: async (_checkout, who) => { calls.push("git"); return commitAuthor(who); },
    block: async (fields) => { calls.push(fields); return { exit: "blocked", reason: fields.reason }; },
    finish: async (exit, reason) => { calls.push([exit, reason]); },
  };
  return { calls, st, tree, on };
}

test("a missing stack ends checkout and drops the ahead record before skipping", async () => {
  const { st, calls, on } = stage();
  on.openOutbox = async () => { throw error("stack-gone"); };
  const aheadPhase = async (phase) => { calls.push(phase); };
  assert.equal(await workBranch(job, st, { aheadPhase }, on), null);
  assert.deepEqual(calls.slice(0, -1), ["end", "dropped"]);
  assert.equal(calls.at(-1)[0], "skipped");
  assert.equal(st.pr.number, 8);
});

test("a ref collision ends checkout and blocks at the branch", async () => {
  const { st, calls, on } = stage();
  const refusal = error("ref-collision");
  on.openOutbox = async () => { throw refusal; };
  assert.equal(await workBranch(job, st, {}, on), null);
  assert.deepEqual(calls, ["end", { reason: refusal.message, cause: "setup", stage: "branch" }, ["blocked", refusal.message]]);
  assert.equal(st.pr.number, 8);
});

test("a branch settings refusal keeps its cause and ends before git configuration", async () => {
  const { st, calls, on } = stage();
  const block = { reason: "settings", cause: "setup" };
  on.branchSettings = async () => ({ ...branchSet, block });
  assert.equal(await workBranch(job, st, {}, on), null);
  assert.deepEqual(calls, ["end", { ...block, stage: "branch" }, ["blocked", block.reason]]);
  assert.equal(st.pr.number, 8);
});

test("branch preparation hands on the fed mirror, author, environment and unfinished checkout step", async () => {
  const { st, calls, tree, on } = stage();
  const result = await workBranch(job, st, { prNow: st.pr }, on);
  assert.deepEqual(calls, ["pending", "git", "feed"]);
  assert.equal(result.preparing, tree.preparing);
  assert.equal(result.outbox, tree.outbox);
  assert.equal(result.base, tree.base);
  assert.equal(result.resumed, true);
  assert.equal(result.defaultBranch, tree.defaultBranch);
  assert.equal(result.branch, tree.branch);
  assert.equal(result.childBase.GITHUB_REF_NAME, tree.branch);
  assert.equal(result.botWho, tree.outbox.author);
  assert.deepEqual(result.botWho, commitAuthor(identity));
  assert.equal(typeof result.outbox.beforePush, "function");
  assert.equal(st.pr.number, 8);
});

test("a clone that cannot be cleaned blocks before LFS", async () => {
  const { st, calls, tree, on } = stage();
  const refusal = error("clone-clean");
  on.enterStage = async () => { throw refusal; };
  assert.equal(await workCheckout({ ...job, local: true }, st, tree, on), null);
  assert.deepEqual(calls, ["end", { reason: refusal.message, cause: "setup", stage: "branch" }, ["blocked", refusal.message]]);
  assert.equal(st.pr.number, 8);
});

test("a continued checkout hands on its entry and guards read the current branch and run", async () => {
  const { st, tree, on } = stage();
  const entry = { continue: true, from: "previous" };
  on.enterStage = async () => entry;
  const result = await workCheckout({ ...job, local: true }, st, { ...tree, runGuards: async () => ({ restart: "now" }), planText: "plan" }, on);
  assert.equal(result.entry, entry);
  assert.equal(result.continued, entry);
  assert.equal(typeof result.keepWork, "function");
  tree.outbox.base = "next";
  tree.outbox.expected = () => "head";
  assert.deepEqual(await result.sourceGuards(), { base: "next", branch: "head", restart: "now", text: "plan" });
  assert.equal(st.pr.number, 8);
});

test("an LFS refusal ends the checkout and keeps the previous PR for the Block", async () => {
  const { st, tree, calls, on } = stage();
  const lfs = { ok: false, used: true, reason: "lfs", warning: "" };
  tree.outbox.lfsSetup = async () => lfs;
  assert.equal(await workLfs(job, st, tree, on), null);
  assert.deepEqual(calls, ["end", { reason: lfs.reason, cause: "setup", stage: "lfs" }, ["blocked", lfs.reason]]);
  assert.equal(st.pr.number, 8);
});

test("a resumed branch hands on the LFS result and the latest open PR", async () => {
  const { st, tree, calls, on } = stage();
  const lfs = { ok: true, used: false, reason: "", warning: "" };
  const openPr = { number: 9 };
  tree.outbox.lfsSetup = async (head) => { calls.push(head); return lfs; };
  on.findPr = async () => { calls.push("read"); return openPr; };
  const result = await workLfs(job, st, tree, on);
  assert.equal(st.pr, openPr);
  assert.equal(result.openPr, openPr);
  assert.equal(result.lfs, lfs);
  assert.deepEqual(calls, [tree.outbox.expected(), "end", "read"]);
});
