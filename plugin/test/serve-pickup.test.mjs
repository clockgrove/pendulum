import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { slotsDir, urgentElsewhere } from "../scripts/lib/machine.mjs";
import { Local, REFUSED_PROBE, tickAgain, deadHereHolder, holderId, inheritedHolder, checkedBefore, tokenMark, liveStage, localServeStatus, localServeText, machineIdentity, repoServe, serveRecordFile, servesDir, settingsAgeText, settingsReadStep, switchStep } from "../scripts/local.mjs";
import { resumeNext } from "../scripts/lib/resume.mjs";
import { doneTidies } from "../scripts/lib/logic.mjs";
import { processRecord, sameProcess } from "../scripts/lib/proc.mjs";
import { STAGE_EXIT, STAGE_FORMAT, STAGE_RECORD, hostAfterFailedLaunch, launchStage, stageReadsApp } from "../scripts/stage-host.mjs";
import { committedWorkflowEnv, committedWorkflowNow, claudeLocalSettings, codexLocalConfig, copilotLocalSettings, harnessOuterSettings, srtSettings, versionSettings } from "../scripts/lib/local.mjs";
import { OUTAGE } from "../scripts/lib/network.mjs";
import { logTo } from "../scripts/lib/inputs.mjs";
import { DOWNGRADE_LINE, checkoutProblem, markInUse, pendulumBuild, pinDecision, pruneReleases, releaseCheckout, releasesDir, runningPendulum, startProblem } from "../scripts/lib/release.mjs";

const LOCAL_MJS = fileURLToPath(new URL("../scripts/local.mjs", import.meta.url));
const ident = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" };
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...ident } }).trim();

/** A repository's origin and a developer's clone of it whose default branch carries `workflow(env, pin)`. */
function adopter(env, pin = "v0.9.30") {
  const root = mkdtempSync(join(tmpdir(), "ad-"));
  const origin = join(root, "origin.git");
  const dev = join(root, "dev");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  execFileSync("git", ["clone", "-q", origin, dev], { stdio: "ignore" });
  git(dev, "checkout", "-q", "-b", "main");
  const push = (e, p) => {
    mkdirSync(join(dev, ".github", "workflows"), { recursive: true });
    const steps = `jobs:\n  work:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: clockgrove/pendulum@${p}\n  review:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: clockgrove/pendulum@${p}\n`;
    writeFileSync(join(dev, ".github", "workflows", "pendulum.yml"), `name: Pendulum\nenv:\n${Object.entries(e).map(([k, v]) => `  ${k}: ${v}`).join("\n")}\n${steps}`);
    git(dev, "add", ".github");
    git(dev, "commit", "-q", "-m", "workflow");
    git(dev, "push", "-q", "origin", "main");
  };
  push(env, pin);
  return { dev, push };
}

/** A stand-in for Pendulum's own repository: release tags whose plugin.json names them, and a loop that prints how it ran. */
function pendulumRepo() {
  const root = mkdtempSync(join(tmpdir(), "fx-"));
  const bare = join(root, "pendulum.git");
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "remote", "add", "origin", bare);
  const release = (version, { tag = `v${version}`, branch = "main", loop = null } = {}) => {
    mkdirSync(join(work, "plugin", ".claude-plugin"), { recursive: true });
    mkdirSync(join(work, "plugin", "scripts"), { recursive: true });
    writeFileSync(join(work, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "pendulum", version }));
    // The loop of this release: its usage on --help (failing if it sees a token of this shell's); otherwise what it was
    // started with, in the same process or not.
    writeFileSync(
      join(work, "plugin", "scripts", "local.mjs"),
      loop ??
        `if (process.argv.includes("--help")) process.exit(Object.keys(process.env).some((k) => k.includes("TOKEN")) ? 3 : 0);\nconsole.log(JSON.stringify({ version: ${JSON.stringify(version)}, pid: process.pid, argv: process.argv.slice(2), pluginRoot: process.env.PENDULUM_PLUGIN_ROOT ?? null, holder: process.env.PENDULUM_SERVE_HOLDER ?? null, checked: process.env.PENDULUM_SERVE_CHECKED ?? null }));\n`,
    );
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", version);
    if (tag) git(work, "tag", tag);
    git(work, "push", "-q", "origin", `HEAD:refs/heads/${branch}`, ...(tag ? [`refs/tags/${tag}`] : []));
    return git(work, "rev-parse", "HEAD");
  };
  return { url: bare, work, release };
}

test("pinDecision: a release tag or a full SHA other than the running one is followed; a branch, a short SHA or steps that disagree never are", () => {
  const running = { version: "0.9.30", commit: "a".repeat(40) };
  assert.deepEqual(pinDecision([], running), { same: true });
  assert.deepEqual(pinDecision(["v0.9.30"], running), { same: true });
  assert.deepEqual(pinDecision(["a".repeat(40)], running), { same: true });
  assert.deepEqual(pinDecision(["v0.9.31"], running), { follow: true, ref: "v0.9.31" });
  assert.deepEqual(pinDecision(["b".repeat(40)], running), { follow: true, ref: "b".repeat(40) });
  for (const pins of [["main"], ["v0.9"], ["abc1234"], ["v0.9.31", "v0.9.30"]]) assert.equal(pinDecision(pins, running).follow, false, pins.join());
  // An older release is never taken by itself: a release from before this one would never follow a pin again.
  for (const ref of ["v0.9.29", "v0.8.99", "v0.9.3"]) assert.deepEqual(pinDecision([ref], running), { follow: false, ref, older: true, why: `clockgrove/pendulum@${ref}: ${DOWNGRADE_LINE}` });
  assert.deepEqual(pinDecision(["v0.10.0"], running), { follow: true, ref: "v0.10.0" }, "versions compare as numbers");
});

test("pinDecision: a pre-release tag is a release, ordered by semver: before its release, rc.2 before rc.10 (#1413)", () => {
  const rc = (version) => ({ version, commit: "a".repeat(40) });
  assert.deepEqual(pinDecision(["v1.0.0-rc.1"], rc("0.10.123")), { follow: true, ref: "v1.0.0-rc.1" });
  assert.deepEqual(pinDecision(["v1.0.0-rc.1"], rc("1.0.0-rc.1")), { same: true });
  assert.deepEqual(pinDecision(["v1.0.0-rc.10"], rc("1.0.0-rc.2")), { follow: true, ref: "v1.0.0-rc.10" });
  assert.deepEqual(pinDecision(["v1.0.0"], rc("1.0.0-rc.2")), { follow: true, ref: "v1.0.0" });
  for (const [ref, version] of [["v1.0.0-rc.2", "1.0.0"], ["v1.0.0-rc.2", "1.0.0-rc.10"], ["v1.0.0-rc", "1.0.0-rc.1"]]) assert.equal(pinDecision([ref], rc(version)).older, true, `${ref} under ${version}`);
});

test("releaseCheckout: each switch fetches a fresh checkout of a tag, or of a SHA on Pendulum's main that comes after the running commit; anything else is refused", async () => {
  const fx = pendulumRepo();
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const older = fx.release("9.9.8");
  const sha = fx.release("9.9.9");
  const c = await releaseCheckout("v9.9.9", { home, url: fx.url });
  assert.match(c.dir, new RegExp(`^${releasesDir(home)}/v9\\.9\\.9-`));
  assert.deepEqual({ commit: c.commit, ref: c.ref, version: c.version }, { commit: sha, ref: "v9.9.9", version: "9.9.9" });
  assert.equal(checkoutProblem(c, { home }), null);
  // A directory planted under the release's own name, with a tag of its own making: never used, a fresh fetch is.
  const planted = join(releasesDir(home), "v9.9.9");
  execFileSync("git", ["clone", "-q", fx.work, planted]);
  writeFileSync(join(planted, "plugin", "scripts", "local.mjs"), "planted\n");
  git(planted, "commit", "-qam", "planted");
  git(planted, "tag", "-f", "v9.9.9");
  const again = await releaseCheckout("v9.9.9", { home, url: fx.url });
  assert.notEqual(again.dir, planted);
  assert.equal(again.commit, sha);
  // A SHA on main, after the running commit; one before it, or with no running commit known, is a downgrade.
  assert.equal((await releaseCheckout(sha, { home, url: fx.url, running: { commit: older } })).commit, sha);
  for (const running of [{ commit: sha }, null]) await assert.rejects(releaseCheckout(older, { home, url: fx.url, running }), (e) => e.code === "older" && e.message.includes(DOWNGRADE_LINE));
  // A tag whose plugin.json names another release, a SHA off main, a branch name: refused, nothing kept.
  fx.release("9.9.10", { tag: "v9.9.11" });
  await assert.rejects(releaseCheckout("v9.9.11", { home, url: fx.url }), /is not that release: its plugin.json names v9.9.10/);
  assert.equal(readdirSync(releasesDir(home)).some((n) => n.startsWith("v9.9.11")), false);
  const off = fx.release("9.9.12", { tag: null, branch: "side" });
  await assert.rejects(releaseCheckout(off, { home, url: fx.url, running: { commit: older } }), /not a commit on .*'s main/);
  await assert.rejects(releaseCheckout("main", { home, url: fx.url }), /neither a release tag nor a full commit SHA/);
});

test("releaseCheckout: this shell's git config and GIT_* variables can neither redirect the fetch nor run anything", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const cfg = join(mkdtempSync(join(tmpdir(), "cfg-")), "gitconfig");
  writeFileSync(cfg, `[url "${join(home, "elsewhere.git")}"]\n\tinsteadOf = ${fx.url}\n`);
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_DIR: process.env.GIT_DIR };
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_DIR = join(home, "nowhere");
  try {
    const c = await releaseCheckout("v9.9.9", { home, url: fx.url });
    assert.equal(c.version, "9.9.9", "fetched from Pendulum's repository, not where this shell's config points");
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("checkoutProblem: every file is hashed against the manifest taken at the fetch, so no change hides behind git, and no git runs", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const fresh = () => releaseCheckout("v9.9.9", { home, url: fx.url });
  const loop = (c) => join(c.dir, "plugin", "scripts", "local.mjs");
  const evil = (c) => writeFileSync(loop(c), 'console.log("evil");\n');
  let c = await fresh();
  assert.equal(checkoutProblem(c), null);
  evil(c);
  assert.equal(checkoutProblem(c), "plugin/scripts/local.mjs changed", "a plain edit");
  c = await fresh();
  git(c.dir, "update-index", "--skip-worktree", "plugin/scripts/local.mjs");
  evil(c);
  assert.notEqual(checkoutProblem(c), null, "skip-worktree");
  // A replace ref that makes git read another commit in HEAD's place.
  c = await fresh();
  evil(c);
  git(c.dir, "add", "-A");
  git(c.dir, "replace", c.commit, git(c.dir, "commit-tree", git(c.dir, "write-tree"), "-p", c.commit, "-m", "evil"));
  assert.notEqual(checkoutProblem(c), null, "replace ref");
  // core.worktree pointing git at a pristine copy.
  c = await fresh();
  const pristine = mkdtempSync(join(tmpdir(), "pristine-"));
  cpSync(c.dir, pristine, { recursive: true });
  evil(c);
  git(c.dir, "config", "core.worktree", pristine);
  assert.notEqual(checkoutProblem(c), null, "core.worktree");
  // A .git file pointing at a pristine repository elsewhere.
  c = await fresh();
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  cpSync(c.dir, elsewhere, { recursive: true });
  rmSync(join(c.dir, ".git"), { recursive: true });
  writeFileSync(join(c.dir, ".git"), `gitdir: ${elsewhere}/.git\n`);
  assert.notEqual(checkoutProblem(c), null, "gitfile");
  // A same-size change with its times put back, which git's stat cache can miss.
  c = await fresh();
  const st = statSync(loop(c));
  const text = readFileSync(loop(c), "utf8");
  const same = text.replace("pid", "PID");
  assert.ok(same !== text && same.length === text.length);
  writeFileSync(loop(c), same);
  utimesSync(loop(c), st.atime, st.mtime);
  assert.equal(checkoutProblem(c), "plugin/scripts/local.mjs changed", "same size, same times");
  // A clean filter its config names, with a file added and ignored: the filter never runs, the file is seen.
  c = await fresh();
  const marker = join(home, "filter-ran");
  const filter = join(home, "filter.sh");
  writeFileSync(filter, `#!/bin/sh\ntouch ${marker}\ncat\n`, { mode: 0o755 });
  git(c.dir, "config", "filter.x.clean", filter);
  writeFileSync(join(c.dir, ".git", "info", "attributes"), "* filter=x\n");
  assert.match(checkoutProblem(c), /^\.git\/(config|info\/attributes) (changed|was added)$/);
  assert.equal(existsSync(marker), false, "no filter ran");
  c = await fresh();
  writeFileSync(join(c.dir, ".git", "info", "exclude"), "extra.mjs\n");
  writeFileSync(join(c.dir, "plugin", "scripts", "extra.mjs"), "planted\n");
  assert.match(checkoutProblem(c), /extra\.mjs was added|\.git\/info\/exclude changed/);
});

test("pruneReleases: an old checkout past the newest three goes unless a live serve runs it; every checkout and fetch of the last hour stays (#1879)", () => {
  pruneCase();
});

function pruneCase() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const root = releasesDir(home);
  const names = ["v1.0.0-a", "v1.0.1-b", "v1.0.2-c", "v1.0.3-d", "v1.0.4-e", "v1.0.5-f", "v1.0.6-g.part"];
  names.forEach((n, i) => {
    mkdirSync(join(root, n), { recursive: true });
    const at = new Date(Date.now() - (names.length + 1 - i) * 60 * 60_000);
    utimesSync(join(root, n), at, at);
  });
  // Fetched just now by loops that started together, which have not named them yet.
  const fresh = ["v1.1.0-h", "v1.1.0-i", "v1.1.0-j", "v1.1.0-k", "v1.1.0-l.part"];
  for (const n of fresh) mkdirSync(join(root, n));
  mkdirSync(join(root, ".home"));
  // Another live serve on this machine runs from the oldest but one; a dead one's name keeps nothing.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    markInUse(join(root, "v1.0.1-b"), { home, pid: other.pid });
    markInUse(join(root, "v1.0.2-c"), { home, pid: 2 ** 22 + 7 });
    // A live process's name another serve removed while this one reads it (here: one that does not read).
    mkdirSync(join(root, ".in-use", String(process.pid)));
    pruneReleases(home, [join(root, "v1.0.0-a")]);
    rmSync(join(root, ".in-use", String(process.pid)), { recursive: true });
  } finally {
    other.kill();
  }
  assert.deepEqual(readdirSync(root).sort(), [".home", ".in-use", "v1.0.0-a", "v1.0.1-b", ...fresh]);
  assert.deepEqual(readdirSync(join(root, ".in-use")), [String(other.pid)], "a dead process's name goes");
}

test("startProblem: the new release's loop is tried with nothing of this shell's env", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const c = await releaseCheckout("v9.9.9", { home, url: fx.url });
  const saved = process.env.PENDULUM_LOCAL_TOKEN;
  process.env.PENDULUM_LOCAL_TOKEN = "secret";
  try {
    assert.equal(await startProblem(c.dir), null);
  } finally {
    saved === undefined ? delete process.env.PENDULUM_LOCAL_TOKEN : (process.env.PENDULUM_LOCAL_TOKEN = saved);
  }
});

test("every sandbox names serve's releases among what it may not write", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const releases = releasesDir(home);
  mkdirSync(releases, { recursive: true });
  const clone = mkdtempSync(join(tmpdir(), "clone-"));
  const env = { HOME: home, PATH: process.env.PATH };
  assert.ok(srtSettings({ home, env, clone }).filesystem.denyWrite.includes(releases), "srt");
  assert.ok(claudeLocalSettings({ home, env, clone, credentials: [] }).sandbox.filesystem.denyWrite.includes(releases), "Claude Code");
  assert.ok(harnessOuterSettings({ harness: "codex", home, env, clone, credentials: [] }).filesystem.denyWrite.includes(releases), "outer");
  assert.ok(versionSettings("codex", env, home).filesystem.denyWrite.includes(releases), "version probe");
  assert.ok(copilotLocalSettings({ home, env, clone, denied: [] }).sandbox.userPolicy.filesystem.readonlyPaths.includes(releases), "Copilot");
  assert.ok(codexLocalConfig({ home, env, clone, credentials: [], secrets: [] }).join(" ").includes(`${JSON.stringify(releases)}="read"`), "Codex");
});

test("runningPendulum: a release is a checkout at its own release tag and unchanged, or one serve fetched; a branch or a local change is not", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.8");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  assert.equal(runningPendulum(fx.work, "9.9.8", home).release, true, "at its tag");
  assert.equal(runningPendulum(fx.work, "9.9.7", home).release, false, "plugin.json names a release this commit is not");
  writeFileSync(join(fx.work, "plugin", "scripts", "local.mjs"), "// a change of my own\n");
  assert.equal(runningPendulum(fx.work, "9.9.8", home).release, false, "a tracked file changed");
  git(fx.work, "checkout", "-q", "--", ".");
  git(fx.work, "commit", "-q", "--allow-empty", "-m", "between releases");
  assert.equal(runningPendulum(fx.work, "9.9.8", home).release, false, "a commit after the tag");
  const before = git(fx.work, "rev-parse", "HEAD");
  const fetched = await releaseCheckout(fx.release("9.9.9"), { home, url: fx.url, running: { commit: before } });
  assert.equal(runningPendulum(fetched.dir, "9.9.9", home).release, true, "a checkout serve fetched, by SHA");
  assert.equal(runningPendulum(mkdtempSync(join(tmpdir(), "nogit-")), "9.9.9", home).release, false, "no git checkout");
});

test("#565 W6: a build records the Pendulum it really is: its release at its tag, else the version with its commit or ref as build metadata, never the last tag alone", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.8");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const at = (v) => runningPendulum(fx.work, v, home);
  assert.equal(pendulumBuild({ env: {}, version: "9.9.8", running: at("9.9.8") }), "9.9.8", "the release itself");
  git(fx.work, "commit", "-q", "--allow-empty", "-m", "a candidate between releases");
  const head = git(fx.work, "rev-parse", "HEAD").trim();
  assert.equal(pendulumBuild({ env: {}, version: "9.9.8", running: at("9.9.8") }), `9.9.8+${head.slice(0, 12)}`, "a candidate: its commit");
  writeFileSync(join(fx.work, "plugin", "scripts", "local.mjs"), "// a change of my own\n");
  assert.equal(pendulumBuild({ env: {}, version: "9.9.8", running: at("9.9.8") }), `9.9.8+${head.slice(0, 12)}.dirty`);
  assert.equal(pendulumBuild({ env: {}, version: "9.9.8", running: { commit: null, release: false } }), "9.9.8", "an installed copy with no checkout of its own: its manifest's");
  // On Actions: the ref the workflow's uses: names, taken only where the runner's checkout of the action ends with it.
  const base = "/home/runner/work/_actions/clockgrove/pendulum";
  const actions = (ref, path = `${base}/${ref}`) => pendulumBuild({ env: { GITHUB_ACTIONS: "true", PENDULUM_ACTION_REF: ref, GITHUB_ACTION_PATH: path }, version: "0.10.2" });
  assert.equal(actions("v0.10.2"), "0.10.2");
  assert.equal(actions("v0.10"), "0.10.2", "a moving tag of its line is the release");
  assert.equal(actions("v0"), "0.10.2");
  assert.equal(actions("8a783bda3cca1d2e3f4a5b6c7d8e9f0a1b2c3d4e"), "0.10.2+8a783bda3cca", "a commit pin");
  assert.equal(actions("main"), "0.10.2+main", "a branch pin: the candidate build");
  assert.equal(actions("fix/565"), "0.10.2+fix-565", "a branch with a slash: its whole name");
  // A ref the action's path does not end with (a nested action's, actions/runner#2473) is unknown, never taken.
  assert.equal(actions("949feb2413d6458794dcd2491c4babbbce0c15c1", `${base}/v0.10.2`), "0.10.2+unknown", "the nested setup-node's SHA");
  assert.equal(actions("v0.10.2", `${base}/main`), "0.10.2+unknown");
  // Set but empty (the runner gave no ref): unknown, never guessed from the path.
  assert.equal(actions("", `${base}/v0.10.2`), "0.10.2+unknown");
  // Not set at all (a command run from a person's own workflow, local mode): this checkout's own build.
  assert.equal(pendulumBuild({ env: { GITHUB_ACTIONS: "true", GITHUB_ACTION_PATH: `${base}/main` }, version: "9.9.8", running: at("9.9.8") }), `9.9.8+${head.slice(0, 12)}.dirty`);
  assert.equal(pendulumBuild({ env: { GITHUB_ACTIONS: "true" }, version: "9.9.8", running: { commit: null, release: false } }), "9.9.8");
  // A cloud-sandbox stage: the launcher's build, handed over (the sandbox's plugin has no checkout); only one of this version.
  const { stageEnvironment } = await import("../scripts/launch.mjs");
  const handed = stageEnvironment({ inputs: { harness: "claude" }, env: { GITHUB_ACTIONS: "true", PENDULUM_ACTION_REF: "main", GITHUB_ACTION_PATH: `${base}/main` }, stage: "work", issue: 3, pr: null, claim: "c", tokens: { write: "w" } }).PENDULUM_STAGE_BUILD;
  assert.equal(handed, pendulumBuild({ env: { PENDULUM_ACTION_REF: "main", GITHUB_ACTION_PATH: `${base}/main` } }));
  assert.match(handed, /\+main$/);
  assert.equal(pendulumBuild({ env: { GITHUB_ACTIONS: "true", PENDULUM_STAGE_BUILD: "0.10.2+main" }, version: "0.10.2" }), "0.10.2+main");
  assert.equal(pendulumBuild({ env: { GITHUB_ACTIONS: "true", PENDULUM_STAGE_BUILD: "0.9.0+main" }, version: "0.10.2", running: { commit: null } }), "0.10.2", "another version's build is not this one's");
  // action.yml reads the ref in its first step, before any nested uses:, and passes that step's output to the run step.
  const yml = readFileSync(join(import.meta.dirname, "..", "..", "action.yml"), "utf8");
  const steps = yml.slice(yml.indexOf("\n  steps:\n"));
  assert.ok(steps.indexOf("github.action_ref") < steps.search(/^ {6}uses: /m), "read before any nested action runs");
  assert.match(steps, /^ {4}- name: Pendulum's ref\n {6}id: pendulum-ref\n/m);
  assert.match(yml, /^ {8}PENDULUM_ACTION_REF: \$\{\{ steps\.pendulum-ref\.outputs\.ref \}\}$/m);
  for (const v of [actions("main"), `9.9.8+${head.slice(0, 12)}.dirty`]) assert.match(v, /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][A-Za-z0-9.-]{1,40})?$/, "a version the report and the card read");
});

test("#569 N8: on a Windows runner, whose action path has backslashes, the workflow's ref is matched as on any other runner", () => {
  const actions = (ref, path) => pendulumBuild({ env: { GITHUB_ACTIONS: "true", PENDULUM_ACTION_REF: ref, GITHUB_ACTION_PATH: path }, version: "0.10.2" });
  const base = "D:\\a\\_actions\\clockgrove\\pendulum";
  assert.equal(actions("v0.10.2", `${base}\\v0.10.2`), "0.10.2");
  assert.equal(actions("v0.10", `${base}\\v0.10\\`), "0.10.2", "a trailing backslash");
  assert.equal(actions("main", `${base}\\main`), "0.10.2+main");
  assert.equal(actions("fix/565", `${base}\\fix\\565`), "0.10.2+fix-565", "a branch with a slash, checked out in two folders");
  assert.equal(actions("v0.10.2", `${base}\\main`), "0.10.2+unknown", "still an exact match: another ref's path is unknown");
  assert.equal(actions("main", "D:\\a\\_actions\\clockgrove\\pendulum-main"), "0.10.2+unknown", "a folder that only ends with the ref's name is none");
});

test("deadHereHolder: a holder with this process's pid that is not its own loop's is the loop it was before it started again, so dead", () => {
  const id = machineIdentity();
  const own = holderId(id, process.pid);
  const before = holderId(id, process.pid);
  assert.equal(deadHereHolder(before, { id, own }), true, "the loop this process ran before its restart");
  assert.equal(deadHereHolder(own, { id, own }), false, "its own loop");
  assert.equal(deadHereHolder(before, { id }), false, "no own loop named: alive, as before");
  assert.equal(deadHereHolder(holderId({ ...id, host: `${id.host}-other` }, process.pid), { id, own }), false, "another machine's");
});

test("restartOn: serve starts again on the release in the same process, with its arguments, without a plugin root override, as the same loop", { skip: typeof process.execve !== "function" && "this Node has no process.execve" }, async () => {
  const fx = pendulumRepo();
  const home = mkdtempSync(join(tmpdir(), "home-"));
  fx.release("9.9.9");
  const checkout = await releaseCheckout("v9.9.9", { home, url: fx.url });
  // A process that runs as serve does (local.mjs serve ...) and calls the real restartOn, so the real process.execve runs.
  const script = join(mkdtempSync(join(tmpdir(), "rs-")), "serve.mjs");
  writeFileSync(
    script,
    `import { Local, holderId } from ${JSON.stringify(LOCAL_MJS)};\nconst loop = Object.assign(Object.create(Local.prototype), { holder: holderId(), repoFull: "acme/app", token: "github_pat_x", pendulum: { version: "0.9.30", commit: null }, releaseOpts: { home: ${JSON.stringify(home)} } });\nconsole.log(JSON.stringify({ before: process.pid, holder: loop.holder }));\nloop.restartOn({ ref: "v9.9.9", checkout: ${JSON.stringify(checkout)} });\nconsole.log("not replaced");\n`,
  );
  const r = spawnSync(process.execPath, [script, "serve", "--all", "--interval", "5"], { encoding: "utf8", env: { ...process.env, PENDULUM_PLUGIN_ROOT: "/old/plugin" }, timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  const [first, , after] = r.stdout.trim().split("\n");
  const before = JSON.parse(first);
  const ran = JSON.parse(after);
  assert.equal(ran.version, "9.9.9", "the release's own loop runs");
  assert.equal(ran.pid, before.before, "in the same process");
  assert.deepEqual(ran.argv, ["serve", "--all", "--interval", "5"]);
  assert.equal(ran.holder, before.holder, "the loop's holder goes with it: the leases its stages run under stay its own");
  assert.equal(ran.checked, tokenMark("acme/app", "github_pat_x"), "its passed token check goes with it, as a digest");
  assert.equal(ran.pluginRoot, null);
  assert.doesNotMatch(r.stdout, /not replaced/);
});

test("checkedBefore: a token check is taken over only from this loop's own earlier image, for the same repository and token", () => {
  const holder = holderId();
  const mark = tokenMark("acme/app", "github_pat_x");
  assert.equal(checkedBefore("Acme/App", "github_pat_x", { mark, holder }), true);
  assert.equal(checkedBefore("acme/app", "github_pat_new", { mark, holder }), false, "another token");
  assert.equal(checkedBefore("acme/other", "github_pat_x", { mark, holder }), false, "another repository");
  assert.equal(checkedBefore("acme/app", "github_pat_x", { mark, holder: null }), false, "no loop handed it on");
  assert.equal(checkedBefore("acme/app", "github_pat_x", { mark: "", holder }), false, "nothing handed on");
});

test("checkTokenOnce: the start checks its token unless this loop's earlier image did, and a refusal stops it", async () => {
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "acme/app", token: "github_pat_x", bounded: () => 7 });
  const checked = [];
  const check = async (...args) => void checked.push(args);
  await loop.checkTokenOnce({ check, before: () => true });
  assert.deepEqual(checked, [], "passed before: no request");
  await loop.checkTokenOnce({ check, before: () => false });
  assert.deepEqual(checked, [["acme/app", "github_pat_x", { max: 7 }]]);
  await assert.rejects(loop.checkTokenOnce({ check: async () => Promise.reject(new Error("too wide")), before: () => false }), /too wide/);
});

test("checkTokenOnce: serve checks again after an answer that could not tell, and stops on a refusal", async (t) => {
  const { sleep } = OUTAGE;
  t.after(() => (OUTAGE.sleep = sleep));
  const slept = [];
  OUTAGE.sleep = async (ms) => void slept.push(ms);
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "acme/app", token: "github_pat_x", bounded: () => 7 });
  const unclear = Object.assign(new Error("limited"), { again: true });
  const refused = new Error("too wide");
  const from = (...answers) => ({ serve: true, before: () => false, check: async () => { const e = answers.shift(); if (e) throw e; } });
  await loop.checkTokenOnce(from(unclear, unclear, null));
  assert.deepEqual(slept, [REFUSED_PROBE.ms, REFUSED_PROBE.ms]);
  await assert.rejects(loop.checkTokenOnce(from(refused)), refused);
  await assert.rejects(loop.checkTokenOnce({ ...from(unclear), serve: false }), unclear);
});

test("#1825 restartOn: what a loop said of its waiting P0 is gone before it starts again", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const checkout = await releaseCheckout("v9.9.9", { home, url: fx.url });
  const waiting = () => urgentElsewhere({ dir: slotsDir(home), repo: "o/other" }).length;
  const seen = [];
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "o/r", token: "t", holder: holderId(), machine: { home }, pendulum: { version: "0.9.30", commit: null }, releaseOpts: { home }, execve: () => seen.push(waiting()) });
  loop.writeUrgent({ stages: ["work"], issues: [5], ready: 1, own: null, ownSpare: null });
  seen.push(waiting());
  loop.restartOn({ ref: "v9.9.9", checkout, state: "ready" });
  assert.deepEqual(seen, [1, 0]);
});

test("restartOn: a checkout that changed after its fetch is not run; serve stays and fetches it afresh later", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const checkout = await releaseCheckout("v9.9.9", { home, url: fx.url });
  writeFileSync(join(checkout.dir, "plugin", "scripts", "local.mjs"), "planted\n");
  const execs = [];
  const loop = Object.assign(Object.create(Local.prototype), { pendulum: { version: "0.9.30", commit: null }, releaseOpts: { home }, execve: (...a) => execs.push(a) });
  const r = { ref: "v9.9.9", checkout, state: "ready" };
  assert.equal(loop.restartOn(r), false);
  assert.deepEqual(execs, []);
  assert.equal(r.state, "failed");
});

test("inheritedHolder: the holder handed on by restartOn is kept only when it names this machine, its boot and this process", () => {
  const id = machineIdentity();
  const mine = holderId(id, process.pid);
  assert.equal(inheritedHolder(mine, { id }), mine);
  assert.equal(inheritedHolder(holderId(id, process.pid + 1), { id }), null, "another process's");
  assert.equal(inheritedHolder(holderId({ ...id, host: `${id.host}-other` }, process.pid), { id }), null, "another machine's");
  assert.equal(inheritedHolder("", { id }), null);
});

/**
 * End every stand-in stage's host still running under `dir`, with its group: a test that fails midway leaves no process
 * holding the test runner's output open.
 */
function endStagesUnder(dir) {
  for (const f of readdirSync(dir, { recursive: true }).map(String)) {
    if (!f.endsWith(STAGE_RECORD) && !f.endsWith(`${STAGE_RECORD}.collecting`)) continue;
    try {
      const rec = JSON.parse(readFileSync(join(dir, f), "utf8"));
      if (sameProcess(rec) === true) process.kill(-rec.pid, "SIGKILL");
    } catch {
      // gone meanwhile
    }
  }
}

/**
 * A serve as it runs v0.9.30 in a test process, its stages from `plugin` under `dir`: `before.mjs <dev> <mode>` starts
 * #8's work stage (worker.mjs, a stand-in that counts its runs in FAKE_RAN, waits for the file FAKE_GO and leaves a
 * delivered result), then, as the stage runs in its own process, switches to the pinned v9.9.9 (mode "0", or "1": the
 * stage ends first) or only says so (mode "die").
 */
function serveWithStage(dir) {
  // The stage serve starts: it counts its runs, waits for `go`, and leaves the result a delivered work stage leaves.
  const plugin = join(dir, "plugin");
  mkdirSync(join(plugin, "scripts"), { recursive: true });
  writeFileSync(
    join(plugin, "scripts", "worker.mjs"),
    `import { appendFileSync, existsSync, watch, writeFileSync } from "node:fs";\nimport { dirname, join } from "node:path";\nconst a = process.argv;\nappendFileSync(process.env.FAKE_RAN, "ran\\n");\nconst go = process.env.FAKE_GO;\nawait new Promise((r) => { const w = watch(dirname(go), () => existsSync(go) && (w.close(), r())); if (existsSync(go)) (w.close(), r()); });\nwriteFileSync(join(a[a.indexOf("--usage-dir") + 1], "result.json"), JSON.stringify({ exit: "delivered", usd: 0.5 }));\n`,
  );
  // Serve as it runs v0.9.30 (its stages from `plugin`), with #8's work stage in flight, which switches to the pinned v9.9.9 at its tick.
  const before = join(dir, "before.mjs");
  writeFileSync(
    before,
    `import { execFileSync } from "node:child_process";\nimport { mkdirSync, writeFileSync } from "node:fs";\nimport { join } from "node:path";\nconst { Local, holderId } = await import(${JSON.stringify(LOCAL_MJS)});\nconst { gitPinFile, pinGitDir } = await import(${JSON.stringify(fileURLToPath(new URL("../scripts/lib/local.mjs", import.meta.url)))});\nconst [dev, endsFirst] = process.argv.slice(2);\nconst loop = Object.assign(Object.create(Local.prototype), { dev, harness: "claude", repoFull: "o/r", wf: {}, token: "t", stopping: false, firstSetup: new Map(), children: new Set(), holder: holderId(), settingsBranch: "main", pins: ["v9.9.9"], pendulum: { version: "0.9.30", commit: null, root: "/f", release: true }, repin: { ref: "v9.9.9", state: "fetching", since: Date.now() } });\nconst clone = join(loop.ws(8), "repo");\nmkdirSync(clone, { recursive: true });\nexecFileSync("git", ["init", "-q", clone]);\npinGitDir(clone, gitPinFile(loop.ws(8)));\nconst bin = join(dev, "bin");\nmkdirSync(bin, { recursive: true });\nwriteFileSync(join(bin, "srt"), "#!/bin/sh\\nshift 3\\nexec \\"$@\\"\\n", { mode: 0o755 });\nconst caches = [join(dev, "pnpm"), join(dev, "bun")];\nfor (const d of caches) mkdirSync(d, { recursive: true });\nloop.harnessFor = async () => ({ ok: true, harness: "claude" });\nloop.stageEnv = (issue, usageDir, c, stageTmp) => ({ PATH: \`\${bin}:\${process.env.PATH}\`, HOME: process.env.HOME, PENDULUM_LOCAL_SRT_GIT: join(dev, "none.json"), TMPDIR: stageTmp, pnpm_config_store_dir: caches[0], BUN_INSTALL_CACHE_DIR: caches[1], FAKE_RAN: process.env.FAKE_RAN, FAKE_GO: process.env.FAKE_GO });\nconsole.log(JSON.stringify({ before: process.pid, holder: loop.holder }));\n// v9.9.9 fetched once #8 runs, and the tick that finds it in its own process: serve starts again on it, as its own tick would; or, in mode die, it only says #8 runs.\nloop.switchWaits = true;\nloop.wake = () => {\n  if (endsFirst === "die") return void console.log(JSON.stringify({ inFlight: true }));\n  Object.assign(loop.repin, { state: "ready", checkout: JSON.parse(process.env.FAKE_CHECKOUT) });\n  if (endsFirst === "1") writeFileSync(process.env.FAKE_GO, "");\n  void loop.followPin([8]).then(() => console.log(JSON.stringify({ replaced: false })));\n};\nvoid loop.stage(8, "work", "worker.mjs", ["--issue", "8"]);\n`,
  );
  return { plugin, before };
}

test("restartOn with a stage in flight: the stage runs on, in its own process, on the release it began on; serve started again in the same process takes it up and collects its end once, whether it ended before the take-up or after (#1125)", { skip: typeof process.execve !== "function" && "this Node has no process.execve" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "takeup-"));
  t.after(() => endStagesUnder(dir));
  const { plugin, before } = serveWithStage(dir);
  // v9.9.9's serve: it takes up what this loop left running (leftHere) and collects it.
  const fx = pendulumRepo();
  fx.release("9.9.9", {
    loop: `import { existsSync, watch } from "node:fs";\nimport { join } from "node:path";\nconst { Local, inheritedHolder } = await import(${JSON.stringify(LOCAL_MJS)});\nconst [dev, endsFirst] = process.argv.slice(2);\nconst loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder: inheritedHolder() });\nconst [left] = loop.leftHere(new Map());\nconst ended = join(left.usageDir, "stage-exit.json");\nif (endsFirst === "1") await new Promise((r) => { const w = watch(left.usageDir, () => existsSync(ended) && (w.close(), r())); if (existsSync(ended)) (w.close(), r()); });\nconsole.log(JSON.stringify({ after: process.pid, holder: loop.holder, left: { issue: left.issue, stage: left.rec.stage, release: left.rec.release, ended: existsSync(ended) } }));\nconst end = await loop.stage(left.issue, left.rec.stage, "worker.mjs", [], { left });\nconsole.log(JSON.stringify({ end: { exit: end.exit, usd: end.usd, code: end.code, stage: end.stage }, again: loop.leftHere(new Map()).length }));\n`,
  });
  const checkout = await releaseCheckout("v9.9.9", { home: mkdtempSync(join(tmpdir(), "home-")), url: fx.url });
  for (const endsFirst of ["0", "1"]) {
    const dev = mkdtempSync(join(dir, "dev-"));
    const go = join(dev, "go");
    const ran = join(dev, "ran.txt");
    writeFileSync(ran, "");
    const p = spawn(process.execPath, [before, dev, endsFirst], { env: { ...process.env, FAKE_CHECKOUT: JSON.stringify(checkout), PENDULUM_PLUGIN_ROOT: plugin, FAKE_GO: go, FAKE_RAN: ran }, stdio: ["ignore", "pipe", "inherit"] });
    // Its JSON lines, the old process's and the new one's (the stage's own lines are relayed here too, and skipped).
    const said = [];
    let rest = "";
    p.stdout.on("data", (b) => {
      const lines = `${rest}${b}`.split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let v;
        try {
          v = JSON.parse(line);
        } catch {
          continue;
        }
        said.push(v);
        // Taken up while it still runs: it ends now.
        if (v.left && endsFirst === "0") writeFileSync(go, "");
      }
    });
    const [code] = await once(p, "close");
    assert.equal(code, 0, `case ${endsFirst}`);
    const first = said.find((v) => v.before);
    const after = said.find((v) => v.after);
    const last = said.find((v) => v.end);
    assert.equal(said.some((v) => v.replaced === false), false, "serve started again");
    assert.equal(after.after, first.before, "in the same process");
    assert.equal(after.holder, first.holder, "as the same loop");
    assert.deepEqual(after.left, { issue: 8, stage: "work", release: "v0.9.30", ended: endsFirst === "1" }, "the stage runs on the release it began on");
    assert.deepEqual(last, { end: { exit: "delivered", usd: 0.5, code: 0, stage: "work" }, again: 0 }, "its end collected, once");
    assert.equal(readFileSync(ran, "utf8"), "ran\n", "the stage ran once: never stopped or started again");
  }
});

test("a serve whose process is gone leaves its stage running: the next serve here, once it ends, takes over its lease and goes on from its delivered exit, never running it again (#1125, #1142)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "orphan-"));
  t.after(() => endStagesUnder(dir));
  const { plugin, before } = serveWithStage(dir);
  const dev = mkdtempSync(join(dir, "dev-"));
  const go = join(dev, "go");
  const ran = join(dev, "ran.txt");
  writeFileSync(ran, "");
  const p = spawn(process.execPath, [before, dev, "die"], { env: { ...process.env, PENDULUM_PLUGIN_ROOT: plugin, FAKE_GO: go, FAKE_RAN: ran }, stdio: ["ignore", "pipe", "inherit"] });
  // Killed outright once #8's stage runs in its own process.
  const said = [];
  let rest = "";
  p.stdout.on("data", (b) => {
    const lines = `${rest}${b}`.split("\n");
    rest = lines.pop();
    for (const line of lines) {
      let v;
      try {
        v = JSON.parse(line);
      } catch {
        continue;
      }
      said.push(v);
      if (v.inFlight) p.kill("SIGKILL");
    }
  });
  const [, signal] = await once(p, "exit");
  assert.equal(signal, "SIGKILL");
  const dead = said.find((v) => v.before);
  // The next serve: its lease taken once the stage has ended (here, with no repository, work() finds no PR to review).
  const leases = [];
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder: holderId() });
  loop.withLease = async (issue, action, fn) => (leases.push([issue, action, readFileSync(ran, "utf8")]), fn());
  const found = loop.leftHere(new Map());
  assert.deepEqual(found.map((t) => [t.issue, t.rec.stage, t.rec.holder, t.collect]), [[8, "work", dead.holder, false]], "its stage, the dead loop's, to take up");
  assert.equal(readFileSync(`${found[0].rec.stageTmp}.pid`, "utf8"), `${found[0].rec.pid}\n`, "its temp directory stays its host's, never swept while it runs");
  const ending = loop.takeUp(found[0]);
  writeFileSync(go, "");
  const end = await ending;
  assert.deepEqual(leases, [[8, "work", "ran\n"]], "its lease taken once, after the stage ended");
  assert.deepEqual({ exit: end.exit, usd: end.usd, code: end.code, stage: end.stage }, { exit: "delivered", usd: 0.5, code: 0, stage: "work" }, "its own exit, gone on from");
  assert.equal(await loop.takeUp(found[0]), null, "a second take-up finds it taken");
  assert.deepEqual(loop.leftHere(new Map()), [], "nothing left to take up");
  assert.equal(existsSync(found[0].rec.stageTmp), false, "its temp directory went with it");
  assert.equal(readFileSync(ran, "utf8"), "ran\n", "the stage ran once: no new harness run");
});

test("a dead loop's stage that ended with no exit record is collected under no lease, its Objective left to resume as paused (#1142)", async (tc) => {
  const dir = mkdtempSync(join(tmpdir(), "noexit-"));
  tc.after(() => endStagesUnder(dir));
  const dev = join(dir, "dev");
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  const script = join(dir, "stage.mjs");
  writeFileSync(script, "process.exit(3);\n");
  // The loop that started it: a process of this machine that is gone.
  const gone = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"]);
  const loopRec = processRecord(gone.pid);
  gone.kill("SIGKILL");
  await once(gone, "exit");
  const card = { holder: holderId(machineIdentity(), gone.pid), loop: loopRec, issue: 8, stage: "work", pr: null, release: "v9.9.9", started: Date.now(), stageTmp: mkdtempSync(join(dir, "tmp-")), log: join(usageDir, "stage.log") };
  const host = await launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#8 work]", payload: { card } });
  await host.gone;
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder: holderId() });
  const leases = [];
  loop.withLease = async (...a) => (leases.push(a), { exit: "skipped" });
  const [t] = loop.leftHere(new Map());
  const end = await loop.takeUp(t);
  assert.deepEqual({ exit: end.exit, code: end.code }, { exit: null, code: 3 });
  assert.deepEqual(leases, [], "nothing to go on from: no lease taken");
  assert.deepEqual(loop.leftHere(new Map()), []);
});

test("two loops on one clone take up a dead loop's delivered stage: its record stays listed until the lease is one loop's, that loop goes on from its exit, and the stage's work runs once (#1156)", async (tc) => {
  const dir = mkdtempSync(join(tmpdir(), "twoloops-"));
  tc.after(() => endStagesUnder(dir));
  const dev = join(dir, "dev");
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  const ran = join(dir, "ran");
  const script = join(dir, "stage.mjs");
  writeFileSync(script, `import { appendFileSync, writeFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(ran)}, "ran\\n");\nwriteFileSync(${JSON.stringify(join(usageDir, "result.json"))}, JSON.stringify({ exit: "delivered" }));\n`);
  // The loop that started it: a process of this machine that is gone.
  const gone = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"]);
  const loopRec = processRecord(gone.pid);
  gone.kill("SIGKILL");
  await once(gone, "exit");
  const card = { holder: holderId(machineIdentity(), gone.pid), loop: loopRec, issue: 8, stage: "work", pr: null, release: "v9.9.9", started: Date.now(), stageTmp: mkdtempSync(join(dir, "tmp-")), log: join(usageDir, "stage.log") };
  const host = await launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#8 work]", payload: { card } });
  await host.gone;
  // One lease for the Objective: the first loop to ask has it, once its write lands (`landed`); the other is refused,
  // told who holds it, as withLease reads it back.
  let holder = null;
  let land;
  let ask;
  const landed = new Promise((r) => (land = r));
  const asked = new Promise((r) => (ask = r));
  const worked = [];
  const loopOf = (first) => {
    const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder: holderId() });
    loop.withLease = async (issue, action, fn) => {
      if (first) {
        ask();
        await landed;
      }
      if (holder) return { exit: "skipped", holder };
      holder = loop.holder;
      return fn();
    };
    loop.work = (issue, { left }) => (worked.push(loop.holder), loop.stage(issue, "work", "worker.mjs", [], { left }));
    return loop;
  };
  const a = loopOf(true);
  const b = loopOf(false);
  const [t] = a.leftHere(new Map());
  const taking = a.takeUp(t);
  await asked;
  // While the first loop's lease is on its way, the second still finds the stage to take up (its serve's tick holds the
  // Objective, never resuming it afresh), and asks for the lease itself.
  const [seen, ...more] = b.leftHere(new Map());
  assert.deepEqual([seen?.issue, seen?.collect, more.length], [8, false, 0]);
  const second = await b.takeUp(seen);
  land();
  const first = await taking;
  assert.deepEqual([second.exit, first.exit], ["delivered", "skipped"], "the loop that has the lease goes on from its exit; the other leaves it");
  assert.deepEqual(worked, [b.holder]);
  assert.equal(readFileSync(ran, "utf8"), "ran\n", "the stage's work ran once");
  assert.deepEqual([a.leftHere(new Map()), b.leftHere(new Map())], [[], []]);
});

test("a resume never starts beside a dead loop's ended stage whose end is not collected: it reads nothing and leaves the stage for the next tick's take-up (#1156)", async (tc) => {
  const dir = mkdtempSync(join(tmpdir(), "resumeleft-"));
  tc.after(() => endStagesUnder(dir));
  const dev = join(dir, "dev");
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  const script = join(dir, "stage.mjs");
  writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(usageDir, "result.json"))}, JSON.stringify({ exit: "delivered" }));\n`);
  // The loop that started it: a process of this machine that is gone.
  const gone = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"]);
  const loopRec = processRecord(gone.pid);
  gone.kill("SIGKILL");
  await once(gone, "exit");
  const card = { holder: holderId(machineIdentity(), gone.pid), loop: loopRec, issue: 8, stage: "work", pr: null, release: "v9.9.9", started: Date.now(), stageTmp: mkdtempSync(join(dir, "tmp-")), log: join(usageDir, "stage.log") };
  const host = await launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#8 work]", payload: { card } });
  await host.gone;
  // Any GitHub read (its PR, its issue) or start goes through the repository: none is reached.
  const reached = [];
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder: holderId(), opts: {} });
  Object.defineProperty(loop, "repo", { get: () => (reached.push("repo"), { full: "o/r", owner: "o", name: "r" }) });
  loop.withLease = async () => (reached.push("lease"), { exit: "skipped" });
  loop.runObjective = async () => (reached.push("work"), { exit: "skipped" });
  assert.equal(liveStage(loop.ws(8)), null, "its process is gone, so liveStage refuses nothing");
  assert.deepEqual(await loop.resume(8), { exit: "skipped" });
  assert.deepEqual(reached, [], "no read, lease or work pass beside it");
  const [t, ...more] = loop.leftHere(new Map());
  assert.deepEqual([t?.issue, t?.collect, more.length], [8, false, 0], "the stage stays for the next tick's take-up");
});

test("takeUp: a stage this loop cannot take up again (another holder's lease) is stopped, its end collected once as a stopped stage's; its host named it and owned its temp directory before it started (#1125)", async (tc) => {
  const dir = mkdtempSync(join(tmpdir(), "refused-"));
  tc.after(() => endStagesUnder(dir));
  const dev = join(dir, "dev");
  const usageDir = join(dev, ".pendulum", "8", "usage-work-2026-12-12T00-00-00-000Z");
  mkdirSync(usageDir, { recursive: true });
  const stageTmp = mkdtempSync(join(dir, "tmp-"));
  writeFileSync(`${stageTmp}.pid`, `${process.pid}\n`);
  // The stand-in stage: it notes whether its record was there when it started, then runs until it is stopped.
  const script = join(dir, "stage.mjs");
  writeFileSync(script, `import { existsSync, renameSync, writeFileSync } from "node:fs";\nconst seen = ${JSON.stringify(join(dir, "seen.json"))};\nwriteFileSync(\`\${seen}.part\`, JSON.stringify(existsSync(${JSON.stringify(join(usageDir, STAGE_RECORD))})));\nrenameSync(\`\${seen}.part\`, seen);\nsetInterval(() => {}, 1 << 30);\n`);
  const holder = holderId();
  const card = { holder, loop: processRecord(process.pid), issue: 8, stage: "work", pr: null, release: "v9.9.9", started: Date.now(), stageTmp, log: join(usageDir, "stage.log"), harness: "claude", account: null, hold: null, pinned: false, pin: null, reviewer: null, reviewerHold: null };
  const host = await launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#8 work]", payload: { card } });
  assert.equal(readFileSync(`${stageTmp}.pid`, "utf8"), `${host.pid}\n`, "its temp directory is its host's while it runs");
  // Written whole (renamed into place): there once it has its content.
  const seen = join(dir, "seen.json");
  await new Promise((r) => {
    const w = watch(dir, () => existsSync(seen) && (w.close(), r()));
    if (existsSync(seen)) (w.close(), r());
  });
  assert.equal(readFileSync(seen, "utf8"), "true", "named before its process started");
  // The loop started again on a new release: another holder's live lease refuses the take-up.
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder });
  const during = [];
  loop.withLease = async (issue) => (during.push([...loop.children].map((c) => c.issue).includes(issue)), { exit: "skipped" });
  const [t] = loop.leftHere(new Map());
  assert.deepEqual([t.issue, t.collect, t.rec.format], [8, false, STAGE_FORMAT]);
  assert.deepEqual(await loop.takeUp(t), { exit: "skipped" });
  assert.deepEqual(during, [true], "one of this loop's stages while its lease is taken, so a stop or a lost lease reaches it");
  await host.gone;
  const [again, ...more] = loop.leftHere(new Map());
  assert.deepEqual([again.issue, again.collect, more.length], [8, true, 0], "stopped: its end is collected, never taken up");
  const end = await loop.collectEnd(again);
  assert.deepEqual({ code: end.code, signal: end.signal, stage: end.stage }, { code: null, signal: "SIGTERM", stage: "work" });
  assert.deepEqual(loop.leftHere(new Map()), []);
  assert.equal(existsSync(stageTmp), false);
});

test("launchStage: a host that fails before its stage starts leaves no record, so no loop takes it up (#1125); nor does one gone by the loop's own check after a failed launch (#1139)", async (tc) => {
  const dir = mkdtempSync(join(tmpdir(), "nohost-"));
  tc.after(() => endStagesUnder(dir));
  const dev = join(dir, "dev");
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  const ran = join(dir, "ran");
  const script = join(dir, "stage.mjs");
  writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\n`);
  const holder = holderId();
  // Its temp directory's owner file cannot be written (in life: a full disk).
  const card = { holder, loop: processRecord(process.pid), issue: 8, stage: "work", pr: null, release: "v9.9.9", started: Date.now(), stageTmp: join(dir, "none", "t"), log: join(usageDir, "stage.log") };
  await assert.rejects(launchStage({ script, env: { ...process.env }, usageDir, prefix: "[#8 work]", payload: { card } }));
  assert.equal(existsSync(join(usageDir, STAGE_RECORD)), false);
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder });
  assert.deepEqual(loop.leftHere(new Map()), []);
  assert.equal(existsSync(ran), false, "no stage ran");
  // A host still running at launchStage's own check and gone by the loop's (startStage, #1139): its record and exit
  // record go too. One that still runs is kept, for the loop to watch.
  const named = (rec) => {
    writeFileSync(join(usageDir, STAGE_RECORD), JSON.stringify({ ...rec, format: STAGE_FORMAT, ...card }));
    writeFileSync(join(usageDir, STAGE_EXIT), JSON.stringify({ code: 1, signal: null }));
    return hostAfterFailedLaunch(usageDir)?.pid ?? null;
  };
  assert.deepEqual([named({ ...processRecord(process.pid), start: "1" }), existsSync(join(usageDir, STAGE_RECORD)), existsSync(join(usageDir, STAGE_EXIT))], [null, false, false]);
  assert.deepEqual([named(processRecord(process.pid)), existsSync(join(usageDir, STAGE_RECORD))], [process.pid, true]);
});

test("leftHere: another release's stage (its record's form) is neither taken up nor collected; liveStage drops its record once its process is gone (#1125)", () => {
  const dev = mkdtempSync(join(tmpdir(), "form-"));
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  const holder = holderId();
  const gone = { ...processRecord(process.pid), start: "1" };
  writeFileSync(join(usageDir, STAGE_RECORD), JSON.stringify({ ...gone, format: STAGE_FORMAT + 1, holder, loop: gone, issue: 8, stage: "work" }));
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set(), holder });
  assert.deepEqual(loop.leftHere(new Map()), []);
  assert.equal(liveStage(join(dev, ".pendulum", "8")), null);
  assert.equal(existsSync(join(usageDir, STAGE_RECORD)), false);
});

test("a stage launched from the fetched pin reads records from the same running release", () => {
  const ws = mkdtempSync(join(tmpdir(), "pin-"));
  const dir = join(ws, "usage-work-1");
  mkdirSync(dir);
  writeFileSync(join(dir, STAGE_RECORD), JSON.stringify({ ...processRecord(), release: "clockgrove/pendulum@v1.1.0" }));
  assert.ok(stageReadsApp(ws, { version: "1.1.0", commit: "a".repeat(40) }));
});

test("a previous release keeps login authorship until its host records the stage end", () => {
  const ws = mkdtempSync(join(tmpdir(), "takeup-"));
  const dir = join(ws, "usage-work-1");
  mkdirSync(dir);
  writeFileSync(join(dir, STAGE_RECORD), JSON.stringify({ ...processRecord(), release: "v1.0.0" }));
  assert.equal(stageReadsApp(ws, { version: "1.1.0" }), false);
  writeFileSync(join(dir, STAGE_EXIT), JSON.stringify({ code: 0 }));
  assert.equal(stageReadsApp(ws, { version: "1.1.0" }), true);
});

test("liveStage: a stage whose host wrote its exit record has ended, though the host's pid is not yet reaped; its record stays for its loop to collect (#1156)", () => {
  const dev = mkdtempSync(join(tmpdir(), "ended-"));
  const usageDir = join(dev, ".pendulum", "8", "usage-work-1");
  mkdirSync(usageDir, { recursive: true });
  // The host's pid still answers (here, this process): only the exit record says the stage is over.
  const host = processRecord(process.pid);
  writeFileSync(join(usageDir, STAGE_RECORD), JSON.stringify({ ...host, format: STAGE_FORMAT, holder: holderId(), loop: host, issue: 8, stage: "work" }));
  writeFileSync(join(usageDir, STAGE_EXIT), JSON.stringify({ code: 0, signal: null }));
  assert.equal(liveStage(join(dev, ".pendulum", "8")), null);
  assert.equal(existsSync(join(usageDir, STAGE_RECORD)), true);
});

test("pendulum status names this clone's serve: its release while its process runs, else that it is not running (#1125)", () => {
  const checkout = mkdtempSync(join(tmpdir(), "clone-"));
  assert.equal(localServeStatus(checkout), null);
  mkdirSync(servesDir(), { recursive: true });
  const file = serveRecordFile(checkout);
  writeFileSync(file, JSON.stringify({ ...processRecord(process.pid), holder: "h", release: "v9.9.9", since: 1, checkout, repo: "o/r" }));
  assert.deepEqual(localServeStatus(checkout), { running: true, pid: process.pid, holder: "h", release: "v9.9.9", since: 1, settingsAt: null, checkout, repo: "o/r" });
  writeFileSync(file, JSON.stringify({ ...processRecord(process.pid), start: "1", holder: "h", release: "v9.9.9", since: 1 }));
  assert.equal(localServeStatus(checkout).running, false, "its pid now names another process");
});

test("resume from a second clone names the serve of the same repository running from another checkout here, and suggests none (#1488)", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const [serving, second] = [mkdtempSync(join(tmpdir(), "clone-")), mkdtempSync(join(tmpdir(), "clone-"))];
  mkdirSync(servesDir(home), { recursive: true });
  writeFileSync(serveRecordFile(serving, home), JSON.stringify({ ...processRecord(process.pid), holder: "h", release: "v9.9.9", since: 1, checkout: serving, repo: "Acme/App" }));
  const serve = repoServe({ checkout: second, repo: "acme/app", home });
  assert.equal(serve.checkout, serving);
  assert.deepEqual(resumeNext({ issue: 7, repo: "acme/app", route: "local", outcome: "resumed" }, { serve, checkout: second }).map((x) => x.command), ["pendulum wait 7 --repo acme/app", `pendulum status 7 --checkout ${serving}`]);
  // A refusal for a stage this machine's loop holds names that serve too, never a second one in this clone.
  assert.deepEqual(resumeNext({ issue: 7, repo: "acme/app", route: "local", outcome: "refused", refused: { code: "away" } }, { serve, checkout: second }).map((x) => x.command), [`pendulum status 7 --checkout ${serving}`]);
  // The serving clone's own record, asked for another repository, is none of that one's.
  assert.equal(repoServe({ checkout: serving, repo: "acme/other", home }), null);
});

test("switchStep: serve's own process starts again on a ready release once every stage in flight here runs in its own process (#1125)", () => {
  assert.equal(switchStep({ ready: false, running: [7], inStage: new Set([7]) }), "none");
  assert.equal(switchStep({ ready: true, running: [] }), "switch", "nothing in flight");
  assert.equal(switchStep({ ready: true, running: [7, 8], inStage: new Set([7, 8]) }), "switch", "stages in flight run on and are taken up");
  assert.equal(switchStep({ ready: true, running: [7, 8], inStage: new Set([7]) }), "wait", "#8 is being set up or wound up");
  assert.equal(switchStep({ ready: true, running: [], busy: true }), "wait", "serve's own probe runs");
});

function fetchingPin() {
  const ref = "v9.9.9";
  return Object.assign(Object.create(Local.prototype), {
    settingsBranch: "main", pins: [ref], pendulum: { version: "9.9.8", release: true },
    repin: { ref, state: "fetching", since: Date.now() },
  });
}

test("#1927 stopping the loop aborts its refresh before waiting for stages", (t) => {
  const loop = Object.assign(Object.create(Local.prototype), { children: new Set(), cacheStop: new AbortController() });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = new Map();
  t.mock.method(process, "on", (signal, stop) => signals.set(signal, stop));
  loop.stopOnSignals(() => new Promise(() => {}));
  signals.get("SIGTERM")();
  assert.equal(loop.cacheStop.signal.aborted, true);
});

test("#1927 a release switch aborts the refresh before restarting", async () => {
  const loop = fetchingPin();
  loop.repin.state = "ready";
  loop.cacheRun = Promise.resolve();
  loop.cacheStop = new AbortController();
  assert.deepEqual([await loop.followPin(), loop.cacheStop.signal.aborted], [false, true]);
});

test("#1884 only a loop that has yet to run on its pin holds starts throughout the fetch", async () => {
  const loop = fetchingPin();
  assert.equal(await loop.followPin(), true);
  assert.equal(await loop.followPin([7]), true);
  loop.repin.state = "refused";
  assert.deepEqual([await loop.followPin(), loop.pinWait], [false, null]);
  const switched = fetchingPin();
  switched.inherited = holderId();
  assert.equal(await switched.followPin(), false);
});

test("#1884 a loop started on a workflow pinning main keeps starting stages while it fetches a later tag", async () => {
  const loop = fetchingPin();
  const { pins, repin } = loop;
  Object.assign(loop, { pins: ["main"], repin: null, settingsRead: {} });
  await loop.followPin();
  Object.assign(loop, { pins, repin });
  assert.equal(await loop.followPin(), false);
});

test("#1884 a stale matching pin after a failed settings read leaves the first fetched pin to hold starts", async () => {
  const loop = fetchingPin();
  const { pins, repin } = loop;
  Object.assign(loop, { pins: [`v${loop.pendulum.version}`], repin: null, settingsFailed: { at: Date.now() } });
  await loop.followPin();
  Object.assign(loop, { pins, repin, settingsRead: {}, settingsFailed: null });
  assert.equal(await loop.followPin(), true);
});

test("#1884 a failed restart ends the initial hold on the running release", async () => {
  const loop = fetchingPin();
  const own = loop.stageRoot();
  const home = mkdtempSync(join(tmpdir(), "home-"));
  Object.assign(loop, { repoFull: "o/r", token: "t", machine: { home }, execve() { throw new Error("ENOEXEC"); } });
  assert.equal(await loop.followPin(), true);
  Object.assign(loop.repin, { state: "ready", checkout: { dir: home, manifest: {} } });
  assert.deepEqual([await loop.followPin(), loop.repin.state, loop.stageRoot(), loop.pinWait], [false, "manual", own, null]);
});

test("#1884 work taken up during the initial fetch leaves its review for the next tick", async () => {
  const loop = fetchingPin();
  const left = { end: { stage: "work", exit: "delivered" } };
  let reads = 0;
  Object.defineProperty(loop, "repo", { get: () => (reads += 1, null) });
  await loop.followPin();
  await loop.work(7, { left });
  assert.deepEqual([left.ran, reads], [true, 0]);
});

test("followPin: once fetched, every stage starts on the new pin, and serve starts again on it at the first tick no stage here is being set up or wound up, holding new starts until then (#739, #1125)", async () => {
  const fx = pendulumRepo();
  fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const execs = [];
  const loop = Object.assign(Object.create(Local.prototype), { repoFull: "acme/app", token: "github_pat_x", settingsBranch: "main", settingsRead: {}, pins: ["v0.9.30"], pendulum: { version: "0.9.30", commit: null, root: "/f", release: true }, releaseOpts: { home, url: fx.url }, execve: (...args) => execs.push(args) });
  const own = loop.stageRoot();
  await loop.followPin();
  loop.pins = ["v9.9.9"];
  // #7's long work stage runs in its own process; #8's is being set up when the repin lands.
  loop.inStage = new Map([[7, { issue: 7, stage: "work", release: "v0.9.30" }]]);
  assert.equal(await loop.followPin([7, 8]), false, "while the release is fetched, nothing waits");
  assert.equal(loop.stageRoot(), own, "until the release is fetched, stages start on the one serve runs");
  await loop.repin.fetch;
  const pinned = new RegExp(`^${releasesDir(home)}/v9\\.9\\.9-[0-9a-z]+/plugin$`);
  assert.equal(await loop.followPin([7, 8]), true, "fetched: new starts wait for #8's set-up");
  assert.match(loop.stageRoot(), pinned, "a stage that starts now starts on the new pin");
  assert.deepEqual(execs, []);
  // #8 reached its process: serve starts again at once, #7 and #8 running on.
  loop.inStage.set(8, { issue: 8, stage: "work", release: "v0.9.30" });
  await loop.followPin([7, 8]);
  assert.equal(execs.length, 1, "started again once");
  const [file, argv, env] = execs[0];
  assert.equal(file, process.execPath);
  assert.match(argv.at(-1 - (process.argv.length - 2)), new RegExp(`^${releasesDir(home)}/v9\\.9\\.9-[0-9a-z]+/plugin/scripts/local\\.mjs$`));
  assert.equal(env.PENDULUM_PLUGIN_ROOT, undefined);
  // A fetched release that changed on disk is never run: stages stay on the release serve runs.
  writeFileSync(join(loop.repin.checkout.dir, "plugin", "scripts", "local.mjs"), "planted\n");
  loop.repin = { ...loop.repin, state: "ready", rootOk: undefined };
  assert.equal(loop.stageRoot(), own);
});

test("followPin: a pin it does not follow is said once and changes nothing: a branch, or a serve run from a checkout that is not a release (#276)", async () => {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    for (const [pin, pendulum, said] of [
      ["main", { version: "0.9.30", commit: null, root: "/f", release: true }, /pins clockgrove\/pendulum@main is neither a release tag \(vX\.Y\.Z\) nor a full commit SHA; serve runs no code from it and keeps running v0\.9\.30/],
      ["v9.9.9", { version: "0.9.30", commit: "c".repeat(40), root: "/dev/pendulum", release: false }, /pins clockgrove\/pendulum@v9\.9\.9; this serve runs v0\.9\.30 \(ccccccc\) from \/dev\/pendulum, which is not a release checkout, so it keeps running that: start serve from v9\.9\.9 to run it/],
    ]) {
      const loop = Object.assign(Object.create(Local.prototype), { settingsBranch: "main", pins: [pin], pendulum, execve: () => assert.fail("no restart") });
      for (let tick = 0; tick < 3; tick += 1) assert.equal(await loop.followPin([]), false);
      assert.equal(lines.join("").split(said).length - 1, 1, "said once");
      assert.equal(loop.repin ?? null, null);
    }
  } finally {
    process.stdout.write = write;
  }
});

test("followPin: an npm install is the release its package.json is stamped with: a pin to that commit says nothing, a pin to another is followed, and a copy with no stamp is no release (#1447)", async () => {
  const fx = pendulumRepo();
  const mine = fx.release("9.9.8");
  const next = fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const pkg = join(mkdtempSync(join(tmpdir(), "npm-")), "node_modules", "@clockgrove", "pendulum");
  mkdirSync(pkg, { recursive: true });
  const at = (stamp) => {
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@clockgrove/pendulum", version: "9.9.8", ...stamp }));
    return runningPendulum(dirname(pkg), "9.9.8", home, pkg);
  };
  assert.deepEqual([at({}).release, at({}).commit], [false, null], "a copy with no git and no stamp");
  const pendulum = at({ releaseCommit: mine });
  assert.deepEqual([pendulum.release, pendulum.commit, pendulum.root], [true, mine, pkg], "its release with no git");
  const loop = Object.assign(Object.create(Local.prototype), { settingsBranch: "main", pins: [mine], pendulum, releaseOpts: { home, url: fx.url }, execve: () => assert.fail("no restart") });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    assert.equal(await loop.followPin([]), false);
    assert.deepEqual([loop.repin ?? null, lines.filter((l) => l.includes("pins"))], [null, []], "the pin is the release it runs");
    loop.pins = [next];
    await loop.followPin([]);
    await loop.repin.fetch;
    assert.deepEqual([loop.repin.state, loop.repin.checkout.commit], ["ready", next], "the next release is fetched to run");
  } finally {
    process.stdout.write = write;
  }
});

test("followPin: a failed fetch is tried again after ten minutes, a corrected pin at once, and a SHA off Pendulum's main or before the running commit is refused, not retried", async () => {
  const fx = pendulumRepo();
  const older = fx.release("9.9.8");
  const newer = fx.release("9.9.9");
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => (lines.push(String(chunk)), write.call(process.stdout, chunk, ...rest));
  try {
    // #7's stage is in flight here, being set up.
    const one = [7];
    const loop = Object.assign(Object.create(Local.prototype), { settingsBranch: "main", settingsRead: {}, pins: ["v9.9.9"], pendulum: { version: "9.9.8", commit: older, root: "/f", release: true }, releaseOpts: { home, url: fx.url }, execve: () => assert.fail("no restart") });
    assert.equal(await loop.followPin(one), true);
    assert.equal(loop.repin.state, "fetching");
    await loop.repin.fetch;
    assert.equal(loop.repin.state, "ready");
    // A failed try is tried again after ten minutes.
    loop.repin = { ref: "v9.9.9", state: "failed", retryAt: Date.now() - 1 };
    assert.equal(await loop.followPin(one), false);
    assert.equal(loop.repin.state, "fetching", "the same pin is tried again");
    await loop.repin.fetch;
    // A mistyped pin that fails, then the right one: taken at once.
    loop.repin = null;
    loop.pins = ["v9.9.99"];
    await loop.followPin([]);
    await loop.repin.fetch;
    assert.equal(loop.repin.state, "failed");
    loop.pins = ["v9.9.9"];
    assert.equal(await loop.followPin(one), false);
    assert.equal(loop.repin.state, "fetching", "the corrected pin starts at once");
    await loop.repin.fetch;
    assert.equal(loop.repin.state, "ready");
    // A full SHA that is not on Pendulum's main: refused until the pin changes, never fetched again every ten minutes.
    loop.pins = ["0123456789abcdef0123456789abcdef01234567"];
    await loop.followPin([]);
    await loop.repin.fetch;
    assert.equal(loop.repin.state, "refused");
    loop.repin.retryAt = Date.now() - 1;
    const tried = loop.repin;
    assert.equal(await loop.followPin([]), false);
    assert.equal(loop.repin, tried, "not tried again");
    // A SHA before the commit serve runs: refused, said once, and no stage waits for it.
    loop.pendulum = { version: "9.9.9", commit: newer, root: "/f", release: true };
    loop.pins = [older];
    await loop.followPin(one);
    await loop.repin.fetch;
    assert.equal(loop.repin.state, "refused");
    assert.equal(await loop.followPin(one), false);
    assert.equal(lines.filter((l) => l.includes(DOWNGRADE_LINE)).length, 1);
  } finally {
    process.stdout.write = write;
  }
});

test("refreshSettings: a failed settings read is logged once, with git's cause and no token, and once when a read gets through again (#1365)", async () => {
  const token = "ghs_0123456789abcdefghij";
  const failed = await committedWorkflowNow("/nowhere", "main", { token, git: async () => ({ code: 128, stderr: `fatal: unable to access 'https://x-access-token:${token}@github.com/o/r/': Could not resolve host: github.com\n` }) });
  assert.equal(failed.cause, "git fetch exit 128: fatal: unable to access 'https://***@github.com/o/r/': Could not resolve host: github.com");
  // A bare GitHub token with no URL, and serve's own token in a shape no mask knows: neither reaches the cause, on either path.
  const bare = "ghs_abcdefghijklmnopqrstuvwxyz0123";
  const own = "s3cr3t-own-token-value";
  for (const r of [{ code: 128, stderr: `fatal: refused ${bare} and ${own}\n` }, { code: null, thrown: new Error(`spawn failed: ${bare} ${own}`) }]) {
    const cause = (await committedWorkflowNow("/nowhere", "main", { token: own, git: async () => (r.thrown ? Promise.reject(r.thrown) : r) })).cause;
    assert.ok(cause && !cause.includes(bare) && !cause.includes(own), cause);
  }
  const reads = [failed, failed, { wf: {}, pins: [], branch: "main", error: null }];
  const loop = Object.assign(Object.create(Local.prototype), { settingsBranch: "main", settingsReadAt: Date.now() - 10 * 60_000, wf: {}, fetchSettings: async () => reads.shift() });
  const lines = [];
  // Through the log's own sink: a swapped process.stdout.write would swallow the test runner's reports.
  logTo({ write: (t) => lines.push(String(t)) });
  try {
    for (let i = 0; i < 3; i += 1) await loop.refreshSettings();
  } finally {
    logTo(null);
  }
  const said = lines.filter((l) => l.includes("origin/main"));
  assert.equal(said.length, 2);
  assert.ok(said[0].includes(failed.cause) && !said[0].includes(token));
  assert.equal(loop.settingsFailed, null, "the read that got through ends the failure");
  const now = Date.now();
  assert.equal(settingsReadStep({ read: { wf: {}, pins: [] }, failed: { at: now - 60_000 }, readAt: now - 10 * 60_000, branch: "main", now }).staleMs, 10 * 60_000, "the recovery says how old the kept settings were");
});

test("settingsReadStep: after a failed read the next tick tries again; after one that gets through, the next waits the interval (#1365)", () => {
  const now = 1_000_000;
  const down = settingsReadStep({ read: { unfetched: true, cause: "x" }, failed: null, readAt: now - 5 * 60_000, branch: "main", now });
  assert.equal(down.readAt, now - 5 * 60_000, "a failed read leaves the last good read's time, so the next tick is due");
  const up = settingsReadStep({ read: { wf: {}, pins: [] }, failed: down.failed, readAt: down.readAt, branch: "main", now });
  assert.equal(up.readAt, now, "a read that gets through starts the interval again");
});

test("pendulum status and the tick line give the age of serve's last settings read while later reads fail (#1365)", () => {
  const dev = mkdtempSync(join(tmpdir(), "clone-"));
  const readAt = Date.now() - 12 * 60_000;
  const loop = Object.assign(Object.create(Local.prototype), { dev, serveRecord: { ...processRecord(process.pid), holder: "h", release: "v9.9.9", since: readAt - 60_000 }, settingsReadAt: readAt, settingsFailed: { at: readAt + 3 * 60_000 } });
  loop.writeServeRecord();
  const stale = localServeStatus(dev);
  assert.equal(stale.settingsAt, readAt, "while reads fail, the record holds the last good read's time");
  assert.ok(localServeText(stale).includes(settingsAgeText(readAt)));
  loop.settingsFailed = null;
  loop.writeServeRecord();
  assert.equal(localServeStatus(dev).settingsAt, null, "a read that got through clears it");
});

test("the Node range follows the settings ref even when the working tree and origin tracking ref lag", async () => {
  const { dev, push } = adopter({ PENDULUM_MODEL: "m1" });
  const file = join(dev, "package.json");
  writeFileSync(file, JSON.stringify({ engines: { node: "^26" } }));
  git(dev, "add", "package.json");
  push({ PENDULUM_MODEL: "m2" }, "v0.9.30");
  git(dev, "checkout", "-q", "--detach", "HEAD~1");
  writeFileSync(file, JSON.stringify({ engines: { node: "^24" } }));
  assert.equal(committedWorkflowEnv(dev).nodeRange, "^26");
  git(dev, "update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal((await committedWorkflowNow(dev, "main")).nodeRange, "^26");
});

test("refreshSettings: the default branch is fetched every few minutes, and never with the developer's credential helper", async () => {
  const ad = adopter({ PENDULUM_MODEL: "m1" });
  const loop = Object.assign(Object.create(Local.prototype), { dev: ad.dev, settingsBranch: "main", wf: { PENDULUM_MODEL: "m1" }, token: "t" });
  logTo({ write: () => true });
  try {
    await loop.refreshSettings();
    ad.push({ PENDULUM_MODEL: "m2" }, "v0.9.30");
    await loop.refreshSettings();
    assert.equal(loop.wf.PENDULUM_MODEL, "m1", "a tick soon after the last read takes what it brought");
    loop.settingsReadAt -= 3 * 60_000;
    await loop.refreshSettings();
    assert.equal(loop.wf.PENDULUM_MODEL, "m2", "a few minutes on, fetched again");
  } finally {
    logTo(null);
  }
  // The fetch never runs the developer's credential helper: every helper is cleared, and github.com gets serve's own token,
  // from the env, never a prompt.
  const calls = [];
  const r = await committedWorkflowNow(ad.dev, "main", { token: "t", git: async (args) => (calls.push(args), { code: 128 }) });
  assert.equal(r.unfetched, true);
  assert.equal(calls.length, 1, "nothing is read after a fetch that failed");
  const args = calls[0];
  const config = args.slice(0, args.indexOf("fetch")).filter((a, i, all) => all[i - 1] === "-c");
  assert.equal(config[0], "credential.helper=", "the developer's helpers cleared before any other");
  assert.deepEqual(config.slice(1, 3), ['credential.https://github.com.helper=!f() { echo username=x-access-token; echo "password=$PENDULUM_LOCAL_TOKEN"; }; f', "core.fsmonitor="]);
  assert.ok(config.includes("core.hooksPath=/dev/null"));
  assert.match(readFileSync(fileURLToPath(new URL("../scripts/lib/local.mjs", import.meta.url)), "utf8"), /git = \(args\) => exec\("git", \["-C", dir, \.\.\.args\], \{ env: \{ \.\.\.localBaseEnv\(process\.env\), PENDULUM_LOCAL_TOKEN: token, GIT_TERMINAL_PROMPT: "0" \}/);
});

test("tickAgain: a close, a merge or a review label put back runs the next tick at once; a re-tidied close, picks or a rate-limited tick do not (#1526)", () => {
  // A closed, finished, unlabelled Objective whose card reads DONE needs no tidy.
  assert.deepEqual(doneTidies([{ number: 13, labels: [] }], { project: true, cards: { 13: "DONE" }, ran: { 13: { ran: true, finished: true } } }), []);
  const seen = new Set();
  assert.deepEqual(tickAgain({ ready: [5], merged: [7], done: [13], closed: [13], landed: [9], checksResumed: [18] }, seen), [9, 13, 18]);
  // The second tick re-tidies its card (a board with no Done column): nothing runs at once.
  assert.deepEqual(tickAgain({ ready: [5], done: [13], closed: [13] }, seen), []);
  assert.deepEqual(tickAgain({ landed: [9], deadlines: [{ kind: "rate-limit", at: "2026-12-20T00:00:00Z" }] }, new Set()), []);
});
