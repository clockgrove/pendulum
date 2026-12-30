import "./temp.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { aheadBody, BLOCKER_EVENT } from "../scripts/lib/ahead.mjs";
import { commandsDigest } from "../scripts/lib/commands-resume.mjs";
import { leaseBody } from "../scripts/lib/reconcile.mjs";
import { setSelf } from "../scripts/lib/logic.mjs";
import { commitAuthor } from "../scripts/lib/session.mjs";
import { InstallBlocked, reviewBranch, reviewInstall, reviewUpdates } from "../scripts/review.mjs";

const ahead = { phase: "built", on: 3, pr: 30, head: "b".repeat(40) };
const comment = { id: 1, user: { login: "pendulum[bot]", type: "Bot" }, body: aheadBody(7, ahead) };
const branchSet = { setup: null, install: null, validation: null, taken: [], unrun: [] };
const identity = { login: "bot", id: 42 };
const lfs = { used: false, ok: true, reason: "", warning: "" };
setSelf(comment.user.login);

function stage() {
  const calls = [];
  const st = { pr: { number: 8, head: { sha: "abc" } }, checkout: tmpdir(), stopInstall: null };
  const inputs = { harness: "codex", reviewerHarness: "claude", workReviewerModel: "work", reviewerModel: "other", ciChecks: ["test"], install: "fetch" };
  const job = {
    repo: { full: "o/r" }, issue: 7, inputs, access: {}, tmp: { agent: tmpdir(), pendulum: tmpdir() }, keeper: {}, deadlineAt: Infinity,
    branch: "pendulum/7", defaultBranch: "trunk", writersKnown: true, progress: async (_line, step) => { calls.push(step); },
  };
  const preparing = { step: { checkout: true }, onProgress: () => {}, end: () => { calls.push("end"); } };
  const outbox = {
    git: async () => ({ code: 0, stdout: "" }), base: "def", carried: async () => null, expected: () => "abc",
    putOn: async (ref, { feed }) => { calls.push(feed, ref); return { code: 0, error: "" }; },
    lfsSetup: async () => lfs,
  };
  const tree = { outbox, preparing, childBase: {}, identity, split: false };
  const on = {
    drop: async () => { calls.push("drop"); },
    applyExit: async (_repo, fields) => { calls.push(fields); return { exit: fields.exit, reason: fields.reason }; },
    finish: async (...args) => { calls.push(args); },
    checkoutStep: async () => preparing,
    gitIdentity: async () => identity,
    listComments: async () => [comment],
    openOutbox: async () => outbox,
    moveRecorder: ({ prOf }) => async () => { calls.push(prOf()); },
    branchSettings: async () => branchSet,
    configureGit: async (_checkout, who) => { calls.push("git"); return commitAuthor(who); },
    installPlugin: async (_checkout, _root, { harness, models }) => { calls.push([harness, models.reviewer]); return []; },
  };
  return { job, st, tree, calls, on };
}

test("#1933 review catches up a named runner in the selected workspace and checks the merge", async () => {
  const { job, st, on, tree: { outbox } } = stage();
  job.inputs.validation = ["true", "named: npm run unit --workspace @scope/lib"];
  outbox.trunk = outbox.base;
  outbox.updateOwed = async () => true;
  outbox.treeIo = (rev) => {
    const files = {
      "package.json": { workspaces: ["modules/*"], scripts: { unit: "true" } },
      "modules/one/package.json": { name: "@scope/lib", scripts: rev === "abc" ? {} : { unit: "true" } },
    };
    return { list: () => Object.keys(files), read: (path) => JSON.stringify(files[path]) ?? null };
  };
  const { rebase } = await reviewBranch(job, st, on);
  assert.equal(rebase.scripts?.behind, true);
  outbox.expected = () => "merged";
  await rebase.scripts.recheck();
  assert.equal(rebase.scripts.behind, false);
});

test("#1933 review updates a mergeable head before checking its validation", async () => {
  const { st, tree } = stage();
  const scripts = { behind: true };
  let head = tree.outbox.expected();
  tree.outbox.expected = () => head;
  await reviewUpdates(st, { ...tree, rebase: { scripts } }, () => false, () => {
    scripts.behind = false;
    head = "merged";
    return { resolved: true };
  });
  assert.equal(tree.outbox.expected(), "merged");
});

test("#1933 local review waits for the merge to supply setup before installing", async () => {
  const { job, st, on, tree } = stage();
  job.inputs.setup = "npm run prepare";
  const ran = [];
  on.runSetup = async () => { ran.push(tree.outbox.expected()); return { ok: true }; };
  on.runnerFileEnv = () => ({});
  on.allowAgentEnv = () => {};
  on.installDeps = async () => { ran.push(job.inputs.install); return { ok: true }; };
  const { installed } = await reviewInstall(job, st, { ...tree, rebase: { scripts: { behind: true, setup: true } } }, on);
  tree.outbox.expected = () => "merged";
  await installed();
  assert.deepEqual(ran, ["merged", job.inputs.install]);
});

test("a review starts checkout even when its unvalidated head conflicts", async () => {
  const { job, st, on, calls, tree } = stage();
  st.pr.mergeable_state = "dirty";
  const result = await reviewBranch(job, st, on);
  assert.equal(result.outbox, tree.outbox);
  assert.deepEqual(calls, []);
});

test("review checks its lease again on a push retry", async () => {
  const { job, st, on } = stage();
  st.leased = { holder: "review" };
  let lost;
  job.progress.lost = (lease) => { lost = lease; };
  const notes = [comment];
  on.listComments = async () => notes;
  const { outbox } = await reviewBranch(job, st, on);
  notes.push({ ...comment, body: leaseBody(job.issue, { ...st.leased, renewed: Date.now() }) });
  await outbox.beforePush();
  notes.pop();
  await assert.rejects(outbox.beforePush());
  assert.equal(lost, null);
});

test("unread ahead records end checkout and skip without dropping the cue", async () => {
  const { job, st, on, calls } = stage();
  job.writersKnown = false;
  on.listComments = async () => [{ ...comment, user: { login: "dev", type: "User" } }];
  assert.equal(await reviewBranch(job, st, on), null);
  assert.equal(st.stopInstall, null);
  assert.deepEqual(calls, ["end", ["skipped", calls[1][1]]]);
});

test("a carried head drops the cue, drafts the PR and waits on the named blocker", async () => {
  const { job, st, tree, on, calls } = stage();
  tree.outbox.carried = async () => ahead.head;
  on.setDraft = async (_repo, number, draft) => { calls.push([number, draft]); };
  assert.equal(await reviewBranch(job, st, on), null);
  assert.equal(st.stopInstall, null);
  assert.deepEqual(calls, ["end", "drop", [st.pr.number, true], ["waiting", calls[3][1], null, null, { event: BLOCKER_EVENT, on: "#3" }]]);
});

test("a settings refusal ends checkout, drops the label and blocks with the branch cause", async () => {
  const { job, st, on, calls } = stage();
  const block = { reason: "settings", cause: "setup" };
  on.branchSettings = async () => ({ ...branchSet, block });
  assert.equal(await reviewBranch(job, st, on), null);
  assert.equal(st.stopInstall, null);
  const exit = calls[2];
  assert.equal(exit.stage, "review");
  assert.equal(exit.exit, "blocked");
  assert.equal(exit.reason, block.reason);
  assert.equal(exit.cause, block.cause);
  assert.deepEqual(calls, ["end", "drop", exit, ["blocked", block.reason]]);
});

test("review passes the checkout and its guards on and reads the latest PR at a later conflict", async () => {
  const { job, st, tree, on, calls } = stage();
  st.pr.mergeable_state = "dirty";
  const result = await reviewBranch(job, st, on);
  assert.equal(result.preparing, tree.preparing);
  assert.equal(result.outbox, tree.outbox);
  assert.equal(result.identity, identity);
  assert.equal(result.childBase.GITHUB_REF_NAME, job.branch);
  assert.deepEqual(result.built, { heads: [ahead.head], prs: [ahead.pr], unread: false });
  assert.equal(typeof result.outbox.beforePush, "function");
  assert.equal(st.stopInstall, null);
  st.pr = { number: 9 };
  await result.outbox.onMoved();
  await result.conflictEnd();
  assert.equal(calls[2].pr, st.pr);
  assert.deepEqual(calls, [9, "drop", calls[2], ["delivered", calls[2].reason]]);
});

test("#1925: review hands over a declined conflict before sending the PR back", async () => {
  const { job, st, on, calls } = stage();
  const { conflictEnd } = await reviewBranch(job, st, on);
  st.postHandover = async ({ validation }) => calls.push(validation);
  await conflictEnd();
  assert.equal(calls[0]?.conflict, true);
  assert.equal(calls[2].exit, "delivered");
});

test("a review LFS failure drops and blocks before installing the plugin", async () => {
  const { job, st, tree, on, calls } = stage();
  const failed = { used: true, ok: false, reason: "lfs", warning: "" };
  tree.outbox.lfsSetup = async () => failed;
  assert.equal(await reviewInstall(job, st, tree, on), null);
  assert.equal(st.stopInstall, null);
  const block = calls[5];
  assert.equal(block.cause, "setup");
  assert.equal(block.exit, "blocked");
  assert.equal(block.reason, failed.reason);
  assert.deepEqual(calls, ["git", {}, "refs/remotes/origin/pendulum/7", "end", "drop", block, ["blocked", failed.reason]]);
});

test("review blocks and finishes with the setup failure's own reason", async () => {
  const { job, st, tree, on, calls } = stage();
  job.inputs.setup = "prepare";
  const reason = "detail";
  on.runSetup = async () => ({ ok: false, reason });
  assert.equal(await reviewInstall(job, st, tree, on), null);
  assert.equal(st.stopInstall, null);
  const [step, drop, block, finish] = calls.slice(-4);
  assert.ok(Number.isFinite(step.end));
  assert.equal(drop, "drop");
  assert.equal(block.reason, reason);
  assert.equal(block.exit, "blocked");
  assert.equal(block.cause, "setup");
  assert.equal(block.commands, commandsDigest(job.inputs));
  assert.equal(finish[0], "blocked");
  assert.equal(finish[1], reason);
});

test("a split review hands on the author, LFS, scratch tree and the one stoppable install", async () => {
  const { job, st, tree, on, calls } = stage();
  let signal;
  on.installDeps = async (_checkout, command, options) => {
    signal = options.signal;
    calls.push(command);
    return { ok: true, repaired: false };
  };
  const result = await reviewInstall(job, st, { ...tree, split: true }, on);
  assert.equal(result.botWho, tree.outbox.author);
  assert.deepEqual(result.botWho, commitAuthor(identity));
  assert.equal(result.lfs, lfs);
  assert.equal(result.install, job.inputs.install);
  assert.equal(result.scratch.install, result.install);
  assert.equal(result.scratch.follow.installTree, st.checkout);
  assert.equal(st.stopInstall, result.installed);
  assert.deepEqual(calls.slice(4), [["codex", "work"], ["claude", "other"]]);
  await result.installed();
  await result.installed();
  assert.equal(calls.length, 8);
  assert.equal(calls.at(-1), result.install);
  assert.equal(signal.aborted, false);
  const previous = signal;
  result.installed.reset();
  await result.installed();
  assert.equal(calls.filter((c) => c === result.install).length, 2);
  st.stopInstall.stop();
  assert.equal(previous.aborted, true);
  assert.equal(signal.aborted, true);
});

test("the returned install raises InstallBlocked only when a review step needs it", async () => {
  const { job, st, tree, on } = stage();
  on.installDeps = async () => ({ ok: false, reason: "dependencies", missing: [], output: "", repairs: 1, code: 1 });
  const result = await reviewInstall(job, st, tree, on);
  assert.equal(st.stopInstall, result.installed);
  await assert.rejects(result.installed(), InstallBlocked);
});
