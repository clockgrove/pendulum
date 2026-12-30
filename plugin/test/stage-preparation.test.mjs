import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { installPlugin } from "../scripts/lib/checkout.mjs";
import { ciRequests } from "../scripts/lib/ci-request.mjs";
import { enterStage, interruptedSource } from "../scripts/lib/continue.mjs";
import { handoffDirs, inFiles, prepareHandover, reviewerIn, writeIn } from "../scripts/lib/handoff.mjs";
import { lfsVersion } from "../scripts/lib/lfs.mjs";
import { lfsRequests } from "../scripts/lib/lfs-request.mjs";
import { gitPinFile, pinGitDir, prepareClone, prepareProtectedPaths, readGitPin } from "../scripts/lib/local.mjs";
import { configureGit } from "../scripts/lib/session.mjs";
import { openStageRequests } from "../scripts/lib/stage-requests.mjs";
import { reviewInstall } from "../scripts/review.mjs";
import { workCheckout, workLfs, workResume } from "../scripts/worker.mjs";
import { open, quiet, repos } from "./fixtures/outbox.mjs";

function checkout(lfs) {
  const r = repos();
  r.put(r.other, "AGENTS.md", "instructions");
  r.put(r.other, ".github/a", "a");
  if (lfs) r.put(r.other, ".gitattributes", "*.bin filter=lfs\n");
  r.run(r.other, "commit", "-qm", "rules");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  // Keep checkout -B from writing branch tracking into the config we measure.
  r.run(r.work, "config", "branch.autoSetupMerge", "false");
  const gitPin = gitPinFile(r.root);
  pinGitDir(r.work, gitPin);
  prepareProtectedPaths(r.work);
  const policy = { clone: r.work, gitPin, gitId: readGitPin(gitPin), codexDir: join(r.root, "roles"), claudeDir: join(r.root, "plugin"), readDirs: [r.root] };
  const env = { ...process.env, ...quiet, PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SANDBOX: JSON.stringify(policy) };
  return { r, env };
}

async function prepare({ r, env }, review) {
  const outbox = await open(r, { agentEnv: env, sandboxed: true });
  const inputs = { harness: "codex", reviewerHarness: "claude", install: "none" };
  const st = { checkout: r.work, access: {} };
  const job = { inputs, local: true, usageDir: join(r.root, "usage"), branch: "pendulum/1", access: st.access, protectedList: [".github/"], deadlineAt: Infinity };
  const tree = { outbox, base: outbox.base, defaultBranch: "main", branch: job.branch, childBase: env, preparing: { end() {} }, identity: { login: "bot" } };
  if (review) {
    await reviewInstall(job, st, { ...tree, split: true }, { configureGit, installPlugin });
  } else {
    const { known } = await configureGit(r.work, { ...tree.identity, protectedList: job.protectedList, outbox, env });
    await outbox.feed({}, { known });
    const entry = await workCheckout(job, st, { ...tree, runGuards: async () => ({}) }, { enterStage, interruptedSource, prepareClone });
    await workLfs(job, st, tree, {});
    await workResume(job, st, { ...tree, ...entry, rebase: {} }, { installPlugin, holdIfStopped: async () => {} });
  }
  const dirs = await handoffDirs(env);
  const io = { dirs };
  const listener = await openStageRequests({ env, routes: [lfsRequests({ io, outbox }), ciRequests({ io })] });
  try {
    const issue = { issue: 1, issueTitle: "a", issueBody: "b" };
    const files = review ? reviewerIn(issue) : inFiles({ ...issue, base: outbox.base });
    if (review) await writeIn(dirs, files, env);
    else await prepareHandover(outbox, dirs.handover, null, env, { input: { dirs, files: () => files } });
    await BACKENDS.local.sandbox.beforeHarness(env, { harness: review ? "claude" : "codex" });
    return { files, dirs };
  } finally {
    listener.stop();
    outbox.close();
  }
}

test("#1913 checkout settings and hand-off files share commands before work and review", async (t) => {
  const lfs = !!(await lfsVersion());
  const stage = checkout(lfs);
  const count = { git: 0, command: 0 };
  for (const profile of Object.keys(count)) t.mock.method(BACKENDS.local.sandbox, profile, ([cmd, ...args]) => {
    count[profile]++;
    return [cmd, args];
  });
  const config = join(stage.r.work, ".git/config");
  const check = async (review, expected) => {
    count.git = count.command = 0;
    const { dirs, files } = await prepare(stage, review);
    assert.equal(count.git, expected);
    // Hand-off directories, request helpers, then the input and any hand-over.
    assert.equal(count.command, 3);
    for (const [name, text] of Object.entries(files)) assert.equal(readFileSync(join(dirs.in, name), "utf8"), text);
    if (!review) assert.equal(readFileSync(join(dirs.handover, ".github/a"), "utf8"), "a");
  };
  const media = lfs ? 2 : 0; // Store inventory, then checkout.
  const plugin = 1; // Install and read back the harness's files.
  const guard = 2; // Clear executable config, then check the read-only paths.
  const work = 1 + 3 + media + plugin + guard; // Settings read, feed, branch switch and clean.
  const review = 1 + 1 + media + 2 * plugin + guard; // Settings read, feed with checkout, both harnesses.
  await check(false, work + 1);
  const unchanged = statSync(config, { bigint: true }).mtimeNs;
  await check(false, work);
  stage.r.run(stage.r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  await check(true, review);
  assert.equal(statSync(config, { bigint: true }).mtimeNs, unchanged);
});

test("#1913 a new checkout keeps lockable files writable, and a Git LFS that cannot set up is the stage's reason", async (t) => {
  if (!(await lfsVersion())) return t.skip("no git-lfs here");
  const r = repos();
  r.put(r.other, ".gitattributes", "*.bin filter=lfs\n*.scene lockable\n");
  r.put(r.other, "a.scene", "one");
  r.run(r.other, "commit", "-qm", "scene");
  r.run(r.other, "push", "-q", "origin", "HEAD:main");
  r.put(r.other, "a.scene", "two");
  r.run(r.other, "commit", "-qm", "change");
  r.run(r.other, "push", "-q", "origin", "HEAD:pendulum/1");
  const ready = async (env) => {
    const outbox = await open(r, { agentEnv: env });
    const { known } = await configureGit(r.work, { login: "bot", protectedList: [], outbox, env });
    await outbox.putOn("refs/remotes/origin/pendulum/1", { feed: {}, known });
    try {
      return await outbox.lfsSetup(outbox.expected());
    } finally {
      outbox.close();
    }
  };
  const env = { ...process.env, ...quiet };
  assert.equal((await ready(env)).ok, true);
  assert.equal(readFileSync(join(r.work, "a.scene"), "utf8"), "two");
  assert.equal(statSync(join(r.work, "a.scene")).mode & 0o200, 0o200);
  const bin = join(r.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git-lfs"), "#!/bin/sh\necho no-toolchain >&2\nexit 2\n", { mode: 0o755 });
  const failed = await ready({ ...env, PATH: `${bin}:${env.PATH}` });
  assert.equal(failed.ok, false);
  // eslint-disable-next-line tests/no-wording-assert -- the words are the stand-in git-lfs's own, carried through
  assert.ok(failed.reason.includes("no-toolchain"));
});
