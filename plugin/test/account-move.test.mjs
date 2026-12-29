import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { whenText } from "../scripts/lib/clock.mjs";

// The stage script serve starts is this file's fake worker: it notes the account its env was made for, waits for FAKE_GO
// when told to (a stage still running), then writes the result.json a test gives it, with that account's name as the real
// worker records it (session.mjs writeUsage `account`). A limit with no reset ends it `paused` only when serve's env says
// automatic choice picked its account (PENDULUM_STAGE_AUTO_ACCOUNT: harness.mjs LIMIT.moves); else it Blocks recording
// the refusal (`limitRefused`), as the real stage does. Set before local.mjs is loaded, so serve's real start, hold, pause
// and resume paths run.
const root = realpathSync(mkdtempSync(join(tmpdir(), "plugin-")));
mkdirSync(join(root, "scripts"));
writeFileSync(
  join(root, "scripts", "worker.mjs"),
  'import { appendFileSync, existsSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nconst a = process.argv;\nappendFileSync(process.env.FAKE_RAN, `${process.env.FAKE_ACCOUNT}\\n`);\nif (process.env.FAKE_GO) while (!existsSync(process.env.FAKE_GO)) await new Promise((r) => setTimeout(r, 20));\nconst r = { ...JSON.parse(process.env.FAKE_RESULT), account: process.env.FAKE_ACCOUNT };\nif (r.usageLimit?.noReset && process.env.PENDULUM_STAGE_AUTO_ACCOUNT !== "1") Object.assign(r, { exit: "blocked", usageLimit: undefined, limitRefused: { harness: r.usageLimit.harness } });\nwriteFileSync(join(a[a.indexOf("--usage-dir") + 1], "result.json"), JSON.stringify(r));\n',
);
process.env.PENDULUM_PLUGIN_ROOT = root;
const { RETRY } = await import("../scripts/lib/github.mjs");
const { accountHolds, holdsDir } = await import("../scripts/lib/holds.mjs");
const { Local, holderId, machineIdentity } = await import("../scripts/local.mjs");
const { accountPin, accountsFile, chooseAccount, harnessAccounts, loadAccounts, pinnedAccount } = await import("../scripts/lib/accounts.mjs");
const { gitPinFile, pinGitDir } = await import("../scripts/lib/local.mjs");
const { choiceTrusted, objectiveSha } = await import("../scripts/lib/objective-trust.mjs");

RETRY.sleep = async () => {};
const MIN = 60_000;
const REPO = { owner: "acme", name: "app", full: "acme/app" };

/** A stand-in home: Claude Code accounts alpha (the default), beta and gamma, and a Codex account cx. Every file is a dummy. */
function fakeHome() {
  const h = realpathSync(mkdtempSync(join(tmpdir(), "move-")));
  for (const d of [".claude", ".codex", ".config/pendulum", "work/claude-a", "work/claude-b", "work/claude-c", "work/codex-x"]) mkdirSync(join(h, d), { recursive: true, mode: 0o700 });
  chmodSync(join(h, ".config", "pendulum"), 0o700);
  const at = (d) => join(h, "work", d);
  writeFileSync(accountsFile(h), JSON.stringify({ claude: [{ name: "alpha", home: at("claude-a") }, { name: "beta", home: at("claude-b") }, { name: "gamma", home: at("claude-c") }], codex: [{ name: "cx", home: at("codex-x") }] }), { mode: 0o600 });
  return h;
}

async function withHome(h, fn) {
  const saved = Object.fromEntries(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_GITHUB_TOKEN"].map((k) => [k, process.env[k]]));
  process.env.HOME = h;
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_GITHUB_TOKEN"]) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

/**
 * Objective #8's labels and timeline as plain values (`kirk`, who can push, labels unless another login is given), and
 * the reads harnessFor and pinTrust make of them, answered from those values (Local `trustRead`: the issue, each label's
 * latest labeler or remover, a login's permission), each labeler read counted. `at()` is the issue's `updated_at`, which
 * moves on a label change as GitHub's does.
 */
function issueOf(labels = ["pendulum:objective", "pendulum:local", "pendulum:running"]) {
  const s = { labels: new Set(labels), events: [], writers: new Set(["maintainer", "kirk"]), updated: 0, labelerReads: 0 };
  const event = (event, name, by) => {
    s.updated += 1;
    s.events.push({ event, label: { name }, actor: { login: by, id: 5, type: "User" } });
  };
  return {
    s,
    names: () => [...s.labels],
    at: () => new Date(Date.UTC(2026, 10, 15) + s.updated * 1000).toISOString(),
    apply: (name, by = "kirk") => (s.labels.add(name), event("labeled", name, by)),
    remove: (name, by = "kirk") => (s.labels.delete(name), event("unlabeled", name, by)),
    read: {
      prime: async () => {},
      issue: async () => ({ labels: [...s.labels].map((name) => ({ name })) }),
      labelers: async (repo, issue, list, opts, kind) => ((s.labelerReads += 1), Object.fromEntries(list.map((l) => [l, s.events.findLast((e) => e.event === kind && e.label.name === l)]).filter(([, e]) => e))),
      permission: async (repo, login) => (s.writers.has(login) ? "write" : "read"),
    },
  };
}

/**
 * A serve on the fake home for Objective #8 (`gh`, issueOf): the real stage, harnessFor (through `trustRead`), holds,
 * pause and resume decisions (pausedDue); the issue's account note and Blocks are kept in `notes` and `blocks`. srt
 * stands in as the git sandbox and the fake worker as the stage. harnessReady is the one stand-in (no harness CLI here).
 */
function serveOn(h, clock, gh = issueOf()) {
  const dev = join(h, "work", `repo-${Math.random().toString(36).slice(2, 8)}`);
  const loop = Object.assign(Object.create(Local.prototype), { dev, harness: "claude", repo: REPO, repoFull: REPO.full, wf: {}, opts: { token: "t" }, stopping: false, firstSetup: new Map(), children: new Set(), clock, holder: holderId(machineIdentity(), process.pid), claimRetryMs: 0 });
  loop.holds = accountHolds({ dir: holdsDir(h) });
  loop.baseEnv = () => ({ PENDULUM_LOCAL_ALL: "1" });
  loop.harnessReady = () => [];
  loop.trustRead = gh.read;
  loop.notes = [];
  loop.noteWrite = async (issue, body) => void loop.notes.push(body);
  loop.blocks = [];
  loop.block = async (issue, name, reason, o = {}) => void loop.blocks.push({ reason, ...o });
  loop.dropOwnLease = async () => {};
  const clone = join(loop.ws(8), "repo");
  mkdirSync(clone, { recursive: true });
  execFileSync("git", ["init", "-q", clone]);
  pinGitDir(clone, gitPinFile(loop.ws(8)));
  const bin = join(h, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "srt"), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  const caches = [join(dev, "pnpm"), join(dev, "bun")];
  for (const d of caches) mkdirSync(d, { recursive: true });
  const ran = join(dev, "ran.txt");
  writeFileSync(ran, "");
  loop.result = {};
  loop.stageEnv = (issue, usageDir, c, stageTmp, script, harness, hosts, account) => ({ PATH: `${bin}:${process.env.PATH}`, PENDULUM_LOCAL_SRT_GIT: join(dev, "none.json"), TMPDIR: stageTmp, pnpm_config_store_dir: caches[0], BUN_INSTALL_CACHE_DIR: caches[1], FAKE_RAN: ran, FAKE_ACCOUNT: account?.name ?? "none", FAKE_RESULT: JSON.stringify(loop.result) });
  loop.ran = () => readFileSync(ran, "utf8").split("\n").filter(Boolean);
  loop.notice = () => loop.notes.at(-1);
  // One tick's resume decision for #8 (pausedHere's per-issue part), on the labels as they stand: [8] when it resumes.
  loop.tick = async () => ((await loop.pausedDue(8, loop.offline.get(8), gh.names(), gh.at(), clock())) ? [8] : []);
  return loop;
}

/** A work stage that ends on its usage limit of `window`, reset at `reset` (ms), as session.mjs usageLimitExit writes it. */
const limited = (reset, since, window = "five_hour") => ({ exit: "paused", usd: 0.1, tokens: { output: 0 }, usageLimit: { harness: "claude", reset: new Date(reset).toISOString(), since: new Date(since).toISOString(), limitType: window } });
/** A work stage run as withLease ends it: a paused one kept paused (outagePaused). */
const work = async (loop) => {
  const r = await loop.stage(8, "work", "worker.mjs", []);
  if (r.exit === "paused") await loop.outagePaused(8, r);
  return r;
};

test("#265: the label's name, decided on the names alone: one pins, two move nothing, a name is an account of the Objective's harness or a problem naming the label", () => {
  assert.deepEqual(accountPin(["pendulum:objective"]), { label: null });
  assert.deepEqual(accountPin(["pendulum:objective", { name: "pendulum:account:Beta" }]), { label: "pendulum:account:Beta", name: "beta" });
  assert.deepEqual(accountPin(["pendulum:account:beta", "pendulum:account:gamma"]), { label: null, two: ["pendulum:account:beta", "pendulum:account:gamma"] });
  const h = fakeHome();
  const loaded = loadAccounts({ home: h, env: {} });
  assert.equal(loaded.ok, true, JSON.stringify(loaded.problems));
  assert.equal(pinnedAccount(loaded, "claude", "beta").account.name, "beta");
  assert.match(pinnedAccount(loaded, "claude", "cx").problem, /^`pendulum:account:cx` names a Codex account, and this Objective runs on Claude Code$/);
  assert.match(pinnedAccount(loaded, "claude", "nobody").problem, /^`pendulum:account:nobody` names no Claude Code account this machine declares \(`alpha`, `beta`, `gamma`\)$/);
  assert.match(pinnedAccount(loaded, "copilot", "copilot").account.name, /^copilot$/, "a harness that declares none has its one account");
  assert.match(pinnedAccount(loaded, "claude", "claude").problem, /names no Claude Code account/, "with accounts declared, the harness's own name is none of them");
  assert.match(pinnedAccount(loaded, "claude", "`@x").problem, /^an account label whose name is no account name names no/, "a name that is no account name is never echoed");
});

test("#265: the label is no edit to the Objective: the plan's record and the choice-label trust check ignore it", async () => {
  assert.equal(objectiveSha("t", "b", ["pendulum:objective", "pendulum:account:beta"]), objectiveSha("t", "b", ["pendulum:objective"]));
  let reads = 0;
  const t = await choiceTrusted(REPO, 8, ["pendulum:objective", "pendulum:account:beta"], {}, { labelers: async () => (reads += 1, {}) });
  assert.equal(t.ok, true);
  assert.equal(reads, 0, "no timeline read for it");
});

const delivered = { exit: "delivered", tokens: { output: 10 }, servedPasses: 1 };

test("#1861: a work pin leaves a separate reviewer's usage pause to automatic choice", async () => {
  const gh = issueOf();
  gh.apply("pendulum:account:cx");
  const now = Date.now();
  const loaded = loadAccounts({ home: fakeHome(), env: {} });
  const loop = Object.assign(Object.create(Local.prototype), { loadedAccounts: () => loaded, harnessReady: () => [], clock: () => now, trustRead: gh.read });
  const reviewer = loop.reviewerAccount("claude").account;
  await loop.limitPaused(8, { ...limited(now + MIN, now), stage: "review", account: reviewer.name, hold: loop.holdOf(reviewer), reviewerLimit: true });
  const due = () => loop.pausedDue(8, loop.offline.get(8), gh.names(), gh.at(), now);
  assert.equal(await due(), false);
  loop.auto = true;
  assert.equal(await due(), true);
  assert.equal(gh.s.labelerReads, 0);
  assert.equal(loop.reviewerAccount("claude").account.name, "beta");
  gh.apply("pendulum:account:beta");
  assert.equal(await due(), false);
});

test("#265: a pause writes the notice; a trusted label moves the paused Objective to a free account at once, read once per label change; a held pin waits for its reset, and a stage started on it is held before it runs; a removal by someone who can push goes back to the default", async () => {
  const h = fakeHome();
  const gh = issueOf();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = serveOn(h, () => t, gh);
    // A stage on alpha (the default) meets its usage limit, reset in an hour.
    loop.result = limited(t + 60 * MIN, t);
    assert.equal((await work(loop)).account, "alpha");
    assert.deepEqual(loop.ran(), ["alpha"]);
    assert.equal(loop.notes.length, 1);
    const first = loop.notice();
    assert.match(first, /Claude Code account `alpha` reached it \(window `five_hour`\), which resets at /);
    assert.match(first, /Free now: `beta` \(apply `pendulum:account:beta`\), `gamma` \(apply `pendulum:account:gamma`\)/);
    assert.ok(!first.includes("@"), "no @mention");
    assert.ok(!first.includes(h), "no path");
    assert.deepEqual(await loop.tick(), [], "no label: it waits for alpha's reset");
    assert.equal(gh.s.labelerReads, 0, "and reads nothing to decide it");
    // A person who can push applies pendulum:account:beta: resumed now, its labeler read once over several ticks.
    gh.apply("pendulum:account:beta");
    for (let i = 0; i < 3; i++) assert.deepEqual(await loop.tick(), [8]);
    assert.equal(gh.s.labelerReads, 1, "once per label change, not every tick");
    // The resume's stage runs on beta, its env made for beta; a stage start reads the labeler afresh.
    loop.result = delivered;
    const moved = await work(loop);
    assert.deepEqual([moved.exit, moved.account, moved.pinned], ["delivered", "beta", true]);
    assert.deepEqual(loop.ran(), ["alpha", "beta"]);
    assert.equal(gh.s.labelerReads, 2);
    // beta meets its own limit, reset in two hours: the notice now names beta; alpha is still held, gamma is free.
    t += 5 * MIN;
    loop.result = limited(t + 120 * MIN, t, "seven_day");
    assert.equal((await work(loop)).account, "beta");
    assert.match(loop.notice(), /Claude Code account `beta` reached it \(window `seven_day`\)/);
    assert.match(loop.notice(), /Free now: `gamma` \(apply `pendulum:account:gamma`\)\. /);
    // The label stays on beta, which is held: it waits for beta's reset, though alpha comes free first.
    t += 60 * MIN;
    assert.deepEqual(await loop.tick(), [], "the pinned account is held: wait");
    // A stage started now on the pin is held before it runs, spending nothing.
    const held = await loop.stage(8, "work", "worker.mjs", []);
    assert.deepEqual([held.exit, held.account, held.usageLimit.held], ["paused", "beta", true]);
    assert.equal(loop.ran().length, 3);
    // A person who can push takes the label off: back to the default, alpha, free now: resumed before beta's reset.
    gh.remove("pendulum:account:beta");
    assert.deepEqual(await loop.tick(), [8]);
    loop.result = delivered;
    assert.equal((await work(loop)).account, "alpha");
    assert.equal(loop.blocks.length, 0, "nothing Blocked");
  });
});

test("#265: someone who cannot push moves nothing: removing a trusted pin leaves a paused Objective waiting, and a second label keeps it waiting on no account, never on the default", async () => {
  const h = fakeHome();
  const gh = issueOf();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = serveOn(h, () => t, gh);
    gh.apply("pendulum:account:beta");
    loop.result = limited(t + 120 * MIN, t);
    assert.equal((await work(loop)).account, "beta");
    // alpha, the default, is free: a removal by a stranger does not move it there.
    gh.remove("pendulum:account:beta", "stranger");
    for (let i = 0; i < 2; i++) assert.deepEqual(await loop.tick(), []);
    assert.match(loop.notice(), /`pendulum:account:beta` was removed by `stranger`, who cannot push to acme\/app and is not a pinned maintainer, so Pendulum does not move the Objective off that account, so it stays paused/);
    // The pin back, and a stranger adds a second label: two labels, it waits, past beta's reset too, said once.
    gh.apply("pendulum:account:beta");
    gh.apply("pendulum:account:gamma", "stranger");
    const before = loop.notes.length;
    t += 121 * MIN;
    for (let i = 0; i < 3; i++) assert.deepEqual(await loop.tick(), []);
    assert.equal(loop.notes.length - before, 1, "said once");
    assert.match(loop.notice(), /`pendulum:account:beta`, `pendulum:account:gamma`: more than one account label moves nothing, so the Objective waits, on no account, until one is left/);
    // A stage started anyway (a race with the tick) starts nothing and Blocks nothing: it waits.
    const waits = await work(loop);
    assert.equal(waits.exit, "paused");
    assert.equal(loop.ran().length, 1, "nothing ran, on the default or anywhere");
    assert.deepEqual(await loop.tick(), [], "still two labels: still waiting");
    // One left: it goes on, on that one.
    gh.remove("pendulum:account:gamma");
    assert.deepEqual(await loop.tick(), [8]);
    assert.equal(loop.notice(), "Pendulum: one account label or none is left, so the Objective goes on.", "the note no longer says it waits");
    loop.result = delivered;
    assert.equal((await work(loop)).account, "beta");
    assert.equal(loop.blocks.length, 0, "never Blocked for it");
    // The dispatcher holds a queued Objective with two labels, whatever its accounts' holds.
    assert.match(loop.limitHold(["pendulum:objective", "pendulum:account:beta", "pendulum:account:gamma"], 8, "x"), /more than one account label moves nothing/);
    await Promise.all(loop.notesInFlight ?? []);
  });
});

test("#265: a labeler who cannot push: a paused Objective stays paused, said once on its notice; at a stage start it Blocks, cause setup, naming the problem; said again when it comes back", async () => {
  const says = /`pendulum:account:beta` was applied by `stranger`, who cannot push to acme\/app and is not a pinned maintainer, so Pendulum does not move the Objective to that account, so it stays paused/;
  const h = fakeHome();
  const gh = issueOf();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = serveOn(h, () => t, gh);
    loop.result = limited(t + 60 * MIN, t);
    await work(loop);
    gh.apply("pendulum:account:beta", "stranger");
    const before = loop.notes.length;
    for (let i = 0; i < 3; i++) assert.deepEqual(await loop.tick(), []);
    assert.equal(loop.notes.length - before, 1, "said once");
    assert.match(loop.notice(), says);
    assert.ok(!loop.notice().includes("`alpha`, `beta`"), "a stranger's label never lists the accounts");
    assert.equal(loop.blocks.length, 0, "a paused Objective is not Blocked for it");
    // At the reset, the stage starts and Blocks.
    t += 61 * MIN;
    assert.deepEqual(await loop.tick(), [8]);
    loop.result = delivered;
    const r = await loop.stage(8, "work", "worker.mjs", []);
    assert.equal(r.exit, "blocked");
    assert.deepEqual(loop.ran(), ["alpha"], "nothing ran");
    const [block] = loop.blocks;
    assert.match(block.reason, new RegExp(says.source.replace(/, so it stays paused$/, "").replace(/^`/, "local mode: `")));
    assert.equal(block.cause, undefined, "Block's own default cause: setup");
    assert.match(block.fix, /Apply one `pendulum:account:<name>` naming an account of this Objective's harness/);
    // The problem fixed (the label off, by someone who can push), then back: said again.
    gh.remove("pendulum:account:beta");
    assert.equal((await loop.stage(8, "work", "worker.mjs", [])).exit, "delivered");
    loop.result = limited(t + 60 * MIN, t);
    await work(loop);
    gh.apply("pendulum:account:beta", "stranger");
    await loop.tick();
    assert.match(loop.notice(), says, "a problem that comes back is said again");
  });
});

test("#265: a paused Objective's lease stays alive while its loop is, so a usage limit's reset a week out is never Blocked as a loop gone away after a day; its lease is written about once an hour", async () => {
  const { LEASE_PAUSE_MS, reconcile } = await import("../scripts/lib/reconcile.mjs");
  const { PAUSED_BEAT_MS, beatDue } = await import("../scripts/local.mjs");
  assert.equal(PAUSED_BEAT_MS, 60 * MIN);
  const h = fakeHome();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = serveOn(h, () => t);
    loop.result = limited(t + 7 * 24 * 60 * MIN, t, "seven_day");
    assert.equal((await work(loop)).exit, "paused");
    // The lease as leaseOf reads it, its renewal GitHub's update time: written again when beatDue says so.
    const claim = { holder: loop.holder, route: "local", action: "work", since: new Date(t - MIN).toISOString(), renewed: t, live: false };
    let beats = 0;
    for (let i = 0; i < 60; i++) {
      t += 30 * MIN;
      assert.deepEqual(await loop.tick(), [], "still waiting");
      if (beatDue(claim, t)) (beats += 1), (claim.renewed = t);
    }
    // What another pass decides of it (lib/reconcile.mjs): a wait for this loop, until the pause from its last renewal.
    const facts = { now: t, issue: { number: 7, open: true, objective: true, draft: false, restart: false, local: true }, lease: claim, exits: [{ kind: "paused", stage: "work", event: "usage-limit", at: claim.since }], pr: null, holder: "run:1", go: null, answered: null, merge: null, rebase: null, queue: false, wait: null, lost: null, resume: false, autoMerge: true, maxParts: 6, pauseMs: LEASE_PAUSE_MS };
    const d = reconcile(facts);
    assert.deepEqual([d.action, d.event], ["wait", "local-pause"], "30 hours on: the dispatcher sees this loop's lease, not one a day old");
    assert.equal(reconcile({ ...facts, lease: { ...claim, renewed: t - LEASE_PAUSE_MS } }).action, "block", "a loop gone a day");
    assert.ok(beats >= 29 && beats <= 31, `about one claim write an hour: ${beats} in 30 h`);
    assert.equal(beatDue(claim, t + PAUSED_BEAT_MS - 1), false);
    assert.equal(beatDue(null, t), false, "no claim read: no write");
    assert.equal(loop.blocks.length, 0);
  });
});

test("#1766: a paused Objective's lease is written at once while it reads as a running stage's, then not before its beat", async () => {
  const { beatDue } = await import("../scripts/local.mjs");
  const now = Date.now();
  const claim = { action: "review", renewed: now, live: true };
  assert.deepEqual([beatDue(claim, now), beatDue({ ...claim, paused: true }, now)], [true, false]);
});

test("#266: the choice: a free account, the one the Objective paused on first, then the least recently limited, then in turn, then the first declared; with all held, the one that resets first", () => {
  const list = ["a", "b", "c"].map((name) => ({ name }));
  const pick = (o) => chooseAccount(list, { until: () => null, ...o }).name;
  const of = (m) => (x) => m[x.name] ?? null;
  assert.equal(pick({}), "a", "nothing known: the first declared");
  assert.equal(pick({ until: of({ a: 5 }) }), "b", "a held account is skipped");
  assert.equal(pick({ limitedAt: of({ a: 100, b: 50 }) }), "c", "one with no limit remembered first");
  assert.equal(pick({ limitedAt: of({ a: 100, b: 50, c: 200 }) }), "b", "then the oldest limit");
  assert.equal(pick({ startedAt: of({ a: 3, b: 1, c: 2 }) }), "b", "then the one started on longest ago");
  assert.equal(pick({ startedAt: of({ a: 3, c: 2 }) }), "b", "one never started on first");
  assert.equal(pick({ prefer: "c", limitedAt: of({ c: 9 }), startedAt: of({ c: 9 }) }), "c", "the paused-on account when it is free");
  assert.equal(pick({ prefer: "c", until: of({ c: 9 }) }), "a", "not when it is held");
  assert.equal(pick({ until: of({ a: 30, b: 10, c: 20 }) }), "b", "all held: the first to reset");
  assert.deepEqual(harnessAccounts(loadAccounts({ home: fakeHome(), env: {} }), "claude").map((a) => a.name), ["alpha", "beta", "gamma"]);
  assert.deepEqual(harnessAccounts({ ok: true, accounts: { claude: [], codex: [], copilot: [] } }, "codex"), [{ name: "codex", harness: "codex", declared: false }]);
});

test("#266: the machine's holds say when an account last met its limit (a served pass is none) and when a stage last started on it, for every serve; a start file another could have planted is not read", () => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "holds-"))), "holds");
  // In the past, so t + 1 is never after the reader's own clock (a later time counts as long ago).
  const t = Date.now() - 10 * MIN;
  const one = accountHolds({ dir });
  const two = accountHolds({ dir });
  one.limit({ harness: "claude", account: "alpha", reset: t + 3 * MIN, now: t });
  one.served({ harness: "claude", account: "alpha", now: t + 5 * MIN, started: t + 4 * MIN });
  assert.equal(two.limitedAt("alpha", t + 5 * MIN), t, "the served pass's record is no limit");
  assert.equal(two.limitedAt("beta", t), null);
  assert.equal(two.startedAt("beta"), null);
  one.started({ harness: "claude", account: "beta", now: t });
  assert.equal(two.startedAt("beta"), t, "another serve reads it");
  two.started({ harness: "claude", account: "beta", now: t + 1 });
  assert.equal(one.startedAt("beta"), t + 1, "replaced whole, the last start wins");
  assert.equal(two.until("beta", t), null, "a start holds nothing");
  const file = join(dir, "beta.started.json");
  const elsewhere = join(dir, "..", "planted.json");
  writeFileSync(elsewhere, JSON.stringify({ harness: "claude", account: "beta", at: t + 99 }));
  rmSync(file);
  symlinkSync(elsewhere, file);
  assert.equal(accountHolds({ dir }).startedAt("beta"), null, "a link is not read");
  rmSync(file);
  writeFileSync(file, JSON.stringify({ harness: "claude", account: "beta", at: t + 99 }), { mode: 0o666 });
  chmodSync(file, 0o666);
  assert.equal(accountHolds({ dir }).startedAt("beta"), null, "nor a file others may write");
});

/** A serve with automatic choice on, on a clock the test moves. */
const autoServe = (h, clock, gh) => Object.assign(serveOn(h, clock, gh), { auto: true });

test("#391: on, picks made before any of their stages starts spread over the measured accounts, the most left first in each round; a start counts until the account's next reading", async () => {
  const h = fakeHome();
  const t = Date.now();
  await withHome(h, async () => {
    const loop = autoServe(h, () => t);
    for (const [name, used] of [["alpha", 0.4], ["beta", 0.41], ["gamma", 0.7]]) loop.holds.reading({ harness: "claude", account: name, now: t - 1000, windows: { seven_day: { used, resetsAt: t + 48 * 60 * MIN } } });
    const picks = [];
    for (let i = 0; i < 6; i++) picks.push(loop.autoAccount("claude", { pick: true }).account.name);
    assert.deepEqual(picks, ["alpha", "beta", "gamma", "alpha", "beta", "gamma"]);
    // Their stages start: the count moves to the machine's start records, shared with every serve.
    for (const n of picks) loop.startedOn({ name: n, harness: "claude", declared: true });
    assert.equal(autoServe(h, () => t).holds.startsSince("alpha", t), 2);
    assert.equal(loop.autoAccount("claude").account.name, "alpha", "two each: the most left");
    loop.holds.reading({ harness: "claude", account: "gamma", now: t, windows: { seven_day: { used: 0.7, resetsAt: t + 48 * 60 * MIN } } });
    assert.equal(loop.autoAccount("claude").account.name, "gamma", "gamma's new reading covers its starts: none since");
  });
});

test("#266: on, a paused Objective resumes on a free account with no label and no person, prefers the account it paused on once that is free, and is held only while every account is", async () => {
  const h = fakeHome();
  const gh = issueOf();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = autoServe(h, () => t, gh);
    loop.result = limited(t + 300 * MIN, t);
    const paused = await work(loop);
    assert.deepEqual([paused.exit, paused.account], ["paused", "alpha"]);
    const notice = loop.notice();
    assert.match(notice, /Claude Code account `alpha` reached it/);
    assert.match(notice, /Free now: `beta`, `gamma`\. This machine chooses accounts by itself, so `pendulum serve` here resumes this Objective on a free one at its next tick, with no label/);
    assert.ok(!notice.includes("(apply"), "no label to apply");
    // The next tick resumes it, reading nothing to decide; its stage starts on beta (alpha, where it paused, is held).
    assert.deepEqual(await loop.tick(), [8]);
    assert.equal(gh.s.labelerReads, 0);
    t += 1000;
    loop.result = limited(t + 20 * MIN, t);
    assert.equal((await work(loop)).account, "beta");
    // beta resets first: the Objective resumes on beta, where its session is, though gamma was never used.
    t += 21 * MIN;
    assert.deepEqual(await loop.tick(), [8]);
    loop.result = delivered;
    assert.equal((await work(loop)).account, "beta");
    // Held only while every account is: alpha alone held lets a queued Objective start; all three hold it until the first reset.
    assert.equal(loop.limitHold(["pendulum:objective"], 8, "u1"), null);
    loop.holds.limit({ harness: "claude", account: "beta", reset: t + 120 * MIN, now: t });
    loop.holds.limit({ harness: "claude", account: "gamma", reset: t + 90 * MIN, now: t });
    const line = loop.limitHold(["pendulum:objective"], 8, "u1");
    assert.equal(line, `every Claude Code account on this machine has its usage limit spent; the first, claude account gamma, resets at ${whenText(t + 90 * MIN)}`);
    loop.auto = false;
    assert.match(loop.limitHold(["pendulum:objective"], 8, "u1"), /^claude account alpha's usage limit is spent until /, "off: the default's hold, as before");
    loop.auto = true;
    // A stage that starts anyway is held on gamma, the first to reset, and waits for it; then goes on there.
    const held = await work(loop);
    assert.deepEqual([held.exit, held.account, held.usageLimit.held], ["paused", "gamma", true]);
    assert.deepEqual(await loop.tick(), [], "every account held: it waits");
    t += 91 * MIN;
    assert.deepEqual(await loop.tick(), [8]);
    assert.equal((await work(loop)).account, "gamma");
    assert.deepEqual(loop.ran(), ["alpha", "beta", "beta", "gamma"]);
    assert.equal(loop.blocks.length, 0);
  });
});

/** A stage that ended on a usage limit or quota with no reset reported, as session.mjs usageLimitExit writes it locally (#332). */
const noReset = (since, harness = "claude") => ({ exit: "paused", usd: 0.1, tokens: { output: 0 }, usageLimit: { harness, reset: null, since: new Date(since).toISOString(), noReset: true } });

test("#332: on, a limit with no reset reported moves the Objective to a free account at the next tick, with no Block and no person, never back to the one it left, which its guess passes over", async () => {
  const h = fakeHome();
  let t = Date.now();
  await withHome(h, async () => {
    const loop = autoServe(h, () => t);
    loop.result = noReset(t);
    const paused = await work(loop);
    assert.deepEqual([paused.exit, paused.account], ["paused", "alpha"]);
    assert.equal(loop.blocks.length, 0, "no Block");
    assert.equal(loop.holds.avoidUntil("alpha", t), t + 60 * MIN, "alpha is passed over for its guess");
    assert.equal(loop.holds.until("alpha", t), null, "a guess, no hold");
    assert.equal(loop.offline.get(8).reset, t + 60 * MIN, "paused at most until the guess's end");
    const notice = loop.notice();
    assert.match(notice, /Claude Code account `alpha` reached its limit with no reset reported, and is passed over until about [^,]+, [^,]+, an estimate\./);
    assert.match(notice, /Free now: `beta`, `gamma`\. This machine chooses accounts by itself/);
    assert.ok(!notice.includes("Every Claude Code account"), notice);
    // The next tick moves it, and its stage starts on a free account, not alpha.
    t += 1000;
    assert.deepEqual(await loop.tick(), [8]);
    loop.result = delivered;
    assert.equal((await work(loop)).account, "beta");
    assert.deepEqual(loop.ran(), ["alpha", "beta"]);
    assert.equal(loop.blocks.length, 0);
    // Every serve on the machine passes alpha over until the guess ends.
    assert.ok(!autoServe(h, () => t).freeAccounts("claude", "none").includes("alpha"));
  });
});

test("#332: a guess is remembered a day past its end, so a limit again within that day counts on (1, 4, then 24 hours) and an account out for weeks is retried less and less; a day later it starts again at an hour", async () => {
  const { GUESS_FORGET_MS, HOLD_FORGET_MS } = await import("../scripts/lib/holds.mjs");
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "holds-"))), "holds");
  const t = Date.now();
  const holds = accountHolds({ dir });
  assert.equal(holds.spent({ harness: "copilot", account: "seat", now: t }), t + 60 * MIN);
  // The guess ended two hours ago, past a hold's hour of memory: the next limit there is the second in a row.
  const second = t + 60 * MIN + 2 * 60 * MIN;
  assert.ok(second - (t + 60 * MIN) > HOLD_FORGET_MS);
  assert.equal(accountHolds({ dir }).spent({ harness: "copilot", account: "seat", now: second }), second + 240 * MIN, "four hours, in every serve");
  const third = second + 240 * MIN + 20 * 60 * MIN;
  assert.equal(accountHolds({ dir }).spent({ harness: "copilot", account: "seat", now: third }), third + 1440 * MIN);
  // A day and more past the last guess's end, it is forgotten (its file too): the count starts again.
  const later = third + 1440 * MIN + GUESS_FORGET_MS + MIN;
  assert.equal(accountHolds({ dir }).spent({ harness: "copilot", account: "seat", now: later }), later + 60 * MIN);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith("seat.")).length, 1, "the forgotten guesses' files are removed");
  // A hold with a reset is still forgotten an hour past its end: its back-off count starts again.
  holds.limit({ harness: "claude", account: "beta", reset: t + MIN, now: t });
  assert.equal(holds.limit({ harness: "claude", account: "beta", reset: t + 2 * HOLD_FORGET_MS, now: t + 2 * HOLD_FORGET_MS }), t + 2 * HOLD_FORGET_MS + 2 * MIN);
});

test("#332: PENDULUM_LOCAL_ENV never carries a control variable into a stage, so no stage moves on a limit unless serve chose its account; a serve with automatic choice off writes no guess", async () => {
  const { localBaseEnv } = await import("../scripts/lib/local.mjs");
  const { PENDULUM_CONTROL_KEYS } = await import("../scripts/lib/inputs.mjs");
  const shell = { PATH: "/bin", PENDULUM_STAGE_AUTO_ACCOUNT: "1", PENDULUM_STAGE_ACCOUNT: "beta", DATABASE_URL: "postgres://x" };
  const base = localBaseEnv(shell, ["PENDULUM_STAGE_AUTO_ACCOUNT", "PENDULUM_STAGE_ACCOUNT", "DATABASE_URL"]);
  assert.equal(base.DATABASE_URL, "postgres://x");
  for (const k of PENDULUM_CONTROL_KEYS) assert.ok(!(k in base), k);
  const h = fakeHome();
  const t = Date.now();
  await withHome(h, async () => {
    const off = serveOn(h, () => t);
    await off.spentPaused(8, { stage: "work", account: "alpha", hold: { key: "alpha", shared: true }, usageLimit: { harness: "claude", reset: null, since: new Date(t).toISOString(), noReset: true } });
    assert.equal(off.holds.avoidUntil("alpha", t), null, "no guess");
    assert.equal(off.blocks.length, 1, "Blocked, as with no move");
    assert.equal(off.blocks[0].cause, "provider-quota");
    assert.match(off.blocks[0].reason, /^Claude Code account `alpha` reached its usage limit or quota with no reset reported, and no other Claude Code account on this machine is free: /);
    assert.equal(off.blocks[0].fix, "Resume once a Claude Code account is free again.");
  });
});
