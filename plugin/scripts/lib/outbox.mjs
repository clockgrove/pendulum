// Pendulum's push. The harness commits in its own checkout and pushes nothing. Pendulum takes the branch as a git bundle
// the agent writes to a pipe (in the agent's own sandbox), fetches it into a bare mirror only Pendulum can write (made
// with mkdtemp under Pendulum's private temp directory, transfer.fsckObjects on), checks it there (protected paths, Git
// LFS pointers and media), pushes it to refs/heads/pendulum/<issue> with an explicit lease on the head Pendulum last
// saw, and reads GitHub's head back. A refused or rejected push, or a head that is not the one pushed, is sticky: the
// stage Blocks. Pendulum runs no git command of its own in the agent's checkout for this.
import { spawn } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants as C, createReadStream, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { backend } from "./backend.mjs";
import { conflictHandover, restoreCwd, restoreToHead } from "./local.mjs";
import { holdIfStopped } from "./stop.mjs";
import { stageChanges } from "./checkout.mjs";
import { LOCK_STALL_MS, lfsStoreDir, openLfsStore } from "./lfs-store.mjs";
import { LEGACY_POINTER_HEAD, LFS_FETCH_WARN_BYTES, lfsRoutedGrep, LFS_REQUEST_CEILING, fetchListed, includedOids, lfsBatch, lfsEndpoint, lfsPinArgs, lfsPinConfig, lfsRefusal, lfsVersion, localMediaCapMb, noReplace, noSmudge, plainLfsBlobs, POINTER_HEAD } from "./lfs.mjs";
import { WORKFLOWS_DIR, WORKSPACE_FILES, fenceDecidable, fixScopeReason, fixScopeRefused, membershipOnly, protectedReason, protectedTouched, pushRefusal, guardCovers, guardLinks, scriptsChanged, settingsFile, setupGuard, setupGuardReason, workflowScopeReason, workflowScopeRefused, workspaceDeclarations, workspaceLockDirs } from "./logic.mjs";
import { agentUser, exec, runnerCommand, sudoEnv } from "./proc.mjs";
import { RETRY } from "./github.mjs";
import { UsageLimitReached } from "./harness.mjs";
import { NetworkDown, OUTAGE, downFor, gitProxyEnv, networkBack, originOf, stoppedWaiting, unreachableNow, waitingOutages } from "./network.mjs";
import { commandFailed, gitError, heldSecrets, log, logName, redactSecrets, secretForms } from "./inputs.mjs";
import { untarAsAgent } from "./untar.mjs";
import { entriesProblem, patchFiles, patchTextProblem, rawEntries } from "./handover.mjs";
import { addedOf, allChanged, hunkHeld, hunkView, hunksOf, keptInput, linesGone, linesHeld, removedOf, removesAny, sameLines } from "./kept.mjs";
import { PROSE_ATTRS, isProse, proseAttrs, sentenceMerge } from "./sentences.mjs";
import { jsonMerge } from "./json-merge.mjs";
import { GATEWAY } from "./adapters/decider.mjs";

/** Why a push that carries a held secret is refused: Pendulum's own words, never the value. */
export const SECRET_PUSH_REASON = "the branch carries a worker secret's value (in a commit's change or message), so nothing was pushed: remove it from the branch's history and rotate the key";

/** Whether `text` (a branch's patches and commit messages) carries any form of a held secret (inputs.mjs secretForms). */
export function carriesSecret(text, values = heldSecrets()) {
  const t = String(text || "");
  return values.flatMap(secretForms).some((f) => t.includes(f));
}

/** The most of `git log -p` the scan reads: a little below V8's longest string (536,870,888 bytes). */
export const SECRET_SCAN_MAX_BYTES = 536_000_000;

/**
 * Why the commits in `range` may not be pushed for the held secrets, or null: every commit's change and message, a merge
 * commit's against its first parent (where a value its resolution adds would show). It fails closed: an unreadable or
 * truncated log refuses too. `git(args, opts)` runs git in Pendulum's mirror.
 */
export async function secretScan(git, range, held = heldSecrets(), maxBytes = SECRET_SCAN_MAX_BYTES) {
  if (!held.length) return null;
  const patches = await git(["log", "-p", "--diff-merges=first-parent", "-U0", "--no-color", "--no-ext-diff", "--text", "--format=%B", range], { maxBytes });
  if (patches.code !== 0 || patches.truncated) return "the branch's commits could not be read whole for worker secrets, so nothing was pushed";
  return carriesSecret(patches.stdout, held) ? SECRET_PUSH_REASON : null;
}

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
// The largest package.json whose `scripts` Pendulum compares (box.outside, the setup scripts' check on push); a larger one
// cannot be read, so every script the commands run counts as changed.
const PACKAGE_JSON_MAX = 1024 * 1024;
/**
 * The most of the file the rebase check's decision model is given whole (box.rebaseLeft); a larger file is shown as the
 * lines around each hunk, JUDGE_VIEW_LINES either side.
 */
export const JUDGE_MAX_BYTES = 32 * 1024;
export const JUDGE_VIEW_LINES = 60;
/**
 * The most of a path's hunks and its file (or their views) asked about in one question: more goes in groups of hunks
 * packed in order up to it; a hunk whose own question (the hunk with the file or its view) is over it is kept when it
 * only adds lines and the head's file holds them all (kept.mjs linesHeld), else not judged.
 */
export const JUDGE_PATH_MAX_BYTES = 64 * 1024;
/** The options of every `-U0` diff the rebase check reads ranges from: no hunks joined, one fixed algorithm. */
const U0 = ["-U0", "--inter-hunk-context=0", "--diff-algorithm=myers"];
/** The gitattributes attribute that declares a path generated: written whole by the repository's `regenerate` command. */
export const GENERATED_ATTR = "pendulum-generated";
/** What a hunk over JUDGE_PATH_MAX_BYTES is told beside "not judged": the declaring step, for a file that is generated. */
export const DECLARE_GENERATED = `if the file is generated, declare it instead: give its path the \`${GENERATED_ATTR}\` attribute in \`.gitattributes\` on the default branch and set PENDULUM_REGENERATE to the command that writes it (docs/INSTALL.md, Generated files); its conflicts then take the default branch's side and the command writes it again`;
/** The most of one file's diff the fence check is given (box.outside): a larger change is not judged, and stays refused. */
export const FENCE_DIFF_MAX = 32 * 1024;
/** The most fenced files the fence check asks about in one reading of the fence; the rest stay refused. */
export const FENCE_MAX_PATHS = 10;
/** The most paths the rebase check asks the decision model about, how many at once, and the most time it spends asking. */
export const JUDGE_MAX_PATHS = 40;
export const JUDGE_AT_ONCE = 4;
export const JUDGE_MAX_MS = 3 * 60_000;
/** Up to `n` names joined, and how many more. */
const listed = (xs, n = 5) => `${xs.slice(0, n).join(", ")}${xs.length > n ? ` and ${xs.length - n} more` : ""}`;

/** The git `git merge-tree --merge-base` needs. */
export const MERGE_BASE_GIT = [2, 40];

/** git's version as [major, minor, patch], or null when it cannot be read. `git` runs git (the mirror's, or any). */
export async function gitVersion(git = (args) => exec("git", args)) {
  const r = await git(["version"]).catch(() => ({ code: 1 }));
  const m = r.code === 0 ? /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(r.stdout)) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}

/** Whether version `v` is at least `min` (both [major, minor, ...]). */
export const gitAtLeast = (v, min) => {
  for (let i = 0; i < min.length; i += 1) if ((v[i] ?? 0) !== min[i]) return (v[i] ?? 0) > min[i];
  return true;
};

/**
 * Whether a failed git network command (fetch, ls-remote, push, lfs push) may go again within GIT_RETRY's bound: it
 * ended with an exit code (not timed out or killed), and, for a push, git's porcelain line for `ref` does not answer it.
 * That line decides by its status alone, never by the reason's words: GitHub's `[remote rejected]` and
 * `[remote failure]` go again whatever the reason (GitHub fails on its side with reasons of any wording); git's own
 * `[rejected]` (a stale lease) and a done line are answers. Any other failure goes again: what git, curl or git-lfs
 * printed is never read. The bound ends the retries, and then GitHub's API reachability probe (unreachableNow) decides
 * between this machine's network (an outage) and a refusal that stands: in the retries of a stage that waits outages
 * out, and on the push's refusal path (pushOutage).
 */
export function gitTransport(r, ref = null) {
  if (!r || r.code === 0 || r.timedOut || r.code == null) return false;
  const line = ref ? refLine(r, ref) : null;
  return line ? /^\[remote (rejected|failure)\]/.test(String(line[2] || "").trim()) : true;
}

/** git's porcelain line for `ref` in a push's output, split at its tabs, or undefined. */
const refLine = (r, ref) => String(r?.stdout ?? "").split("\n").map((l) => l.split("\t")).find((f) => f[1]?.endsWith(`:${ref}`));

/**
 * What a push of `ref` refused past its retries comes to, given `down`, GitHub's probe once the tries are spent
 * (unreachableNow's {origin, code}, or null when GitHub answers): when the push got no final answer (gitTransport: a
 * `[remote rejected]` or `[remote failure]` on the ref, whatever its reason, or no answer at all) and GitHub does not
 * answer the probe either, the outage `down`; else null, a refusal that stands.
 */
export const pushOutage = (r, ref, down) => (down && gitTransport(r, ref) ? down : null);

/**
 * The log line of a push of `branch` that `r` ({code, stdout, stderr}) refused: GitHub's own text (its `remote:` lines,
 * the ref's porcelain line with its reason, git's errors), secrets redacted (log) before it is cut, so a cut never
 * leaves part of a held secret.
 */
export function refusedPushLog(branch, r) {
  const said = String(`${r.stdout}\n${r.stderr}`).split("\n").map((l) => l.trim()).filter((l) => l && l !== "Done" && !/^To /.test(l));
  return `git push of refs/heads/${branch} refused (exit ${r.code}): ${said.length ? redactSecrets(said.join(" | ")).slice(0, 2000) : "git printed nothing"}`;
}

/**
 * The bound on one git network command's retries: four tries (waits of 2, 4, 8 s, each spread by up to 30%) within a
 * minute and the stage's real end. The outbox's `deadlineAt` is the work's deadline; the stage keeps 15 minutes after it
 * for its exit (session.mjs deadline), and a push made then (a timed-out stage's last) is a normal one.
 */
export const GIT_RETRY = { tries: 4, maxWaitMs: 60_000, exitReserveMs: 15 * 60_000 };

/**
 * Run `cmd` and stream its stdout into a new file (O_EXCL, O_NOFOLLOW), at most `cap` bytes. Resolves
 * {code, stderr, bytes, over}. The bundle and LFS objects come through here: read as the agent, written as Pendulum.
 */
export function pipeToFile(cmd, args, { cwd, env, file, cap }) {
  return new Promise((resolve, reject) => {
    const fd = openSync(file, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    const isSudo = cmd === "sudo" || cmd === "/usr/bin/sudo";
    if (!isSudo && agentUser() && !cmd.includes("/")) [cmd, env] = runnerCommand(cmd, env);
    const child = spawn(cmd, args, { cwd, env: isSudo ? sudoEnv(args, env) : env, stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0;
    let over = false;
    const err = [];
    child.stdout.on("data", (chunk) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > cap) {
        over = true;
        child.kill("SIGKILL");
        return;
      }
      writeSync(fd, chunk);
    });
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (e) => {
      closeSync(fd);
      reject(e);
    });
    child.on("close", (code) => {
      closeSync(fd);
      resolve({ code, stderr: Buffer.concat(err).toString("utf8"), bytes, over });
    });
  });
}

/** sha256 and size of a file Pendulum owns. */
function digest(file) {
  const fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW);
  try {
    const h = createHash("sha256");
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    return { sha256: h.digest("hex"), size: fstatSync(fd).size };
  } finally {
    closeSync(fd);
  }
}

/** A Git LFS pointer's {oid, size}, from a blob's text, or null (both spec versions git-lfs reads). */
export function parsePointer(text) {
  const lines = String(text).split("\n");
  if (lines[0] !== POINTER_HEAD && lines[0] !== LEGACY_POINTER_HEAD) return null;
  const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text)?.[1];
  const size = Number(/^size (\d+)$/m.exec(text)?.[1]);
  return oid && Number.isFinite(size) ? { oid, size } : null;
}

/**
 * The git credential helper for Pendulum's own network calls, as env config (so every git and git-lfs process in the
 * mirror has it, and nothing on disk does): no inherited helper, and for https://github.com only, the token from that
 * one process's env.
 */
const HELPER = "!f() { echo username=x-access-token; echo \"password=$PENDULUM_GIT_TOKEN\"; }; f";
/** Add [key, value] pairs to an env's GIT_CONFIG_* list. */
export function addConfig(env, pairs) {
  let n = Number(env.GIT_CONFIG_COUNT) || 0;
  const out = { ...env };
  for (const [k, v] of pairs) {
    out[`GIT_CONFIG_KEY_${n}`] = k;
    out[`GIT_CONFIG_VALUE_${n}`] = v;
    n += 1;
  }
  out.GIT_CONFIG_COUNT = String(n);
  return out;
}

export const credentialEnv = (token) => ({ GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "credential.helper", GIT_CONFIG_VALUE_0: "", GIT_CONFIG_KEY_1: "credential.https://github.com.helper", GIT_CONFIG_VALUE_1: HELPER, ...(token ? { PENDULUM_GIT_TOKEN: token } : {}) });

/**
 * The pack inside a bundle, indexed into `mirror` with `git index-pack --strict` (every object fsck-checked, whatever
 * the git version), its prerequisites checked against what the mirror has, and its objects checked complete. Returns
 * the bundle's one ref's commit. The bundle is the agent's: only a v2 or v3 header with one ref is read.
 */
async function indexBundle(file, git) {
  const fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW);
  const head = Buffer.alloc(65536);
  const n = readSync(fd, head, 0, head.length, 0);
  closeSync(fd);
  const end = head.subarray(0, n).indexOf("\n\n");
  if (end < 0) throw new Error("the agent's bundle has no header");
  const lines = head.subarray(0, end).toString("utf8").split("\n");
  if (!/^# v[23] git bundle$/.test(lines[0])) throw new Error("the agent's bundle is not a git bundle");
  const prereqs = [];
  const refs = [];
  for (const l of lines.slice(1)) {
    if (l.startsWith("@")) continue;
    const m = /^(-?)([0-9a-f]{40,64})(?: (.*))?$/.exec(l);
    if (!m) throw new Error("the agent's bundle has a malformed header");
    (m[1] ? prereqs : refs).push(m[2]);
  }
  if (refs.length !== 1) throw new Error(`the agent's bundle carries ${refs.length} refs, not one`);
  for (const p of prereqs) if ((await git(["cat-file", "-e", `${p}^{commit}`])).code !== 0) throw new Error("the agent's bundle needs a commit GitHub does not have");
  const idx = await new Promise((resolve, reject) => {
    const [gitCmd, gitEnv] = agentUser() ? runnerCommand("git", git.env()) : ["git", git.env()];
    const child = spawn(gitCmd, ["index-pack", "--strict", "--stdin", "--fix-thin"], { cwd: git.dir, env: gitEnv, stdio: ["pipe", "pipe", "pipe"] });
    const err = [];
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr: Buffer.concat(err).toString("utf8") }));
    // index-pack may exit before it reads the whole pack (a bad pack, an unreadable mirror): its exit code is the
    // answer, so a write to its closed stdin (EPIPE) is not an error of its own, and a failed read of the bundle is.
    child.stdin.on("error", () => {});
    const pack = createReadStream(file, { start: end + 2 });
    pack.on("error", (e) => {
      child.kill();
      reject(e);
    });
    pack.pipe(child.stdin);
  });
  if (idx.code !== 0) throw commandFailed("the agent's bundle failed Pendulum's object check", idx);
  // Every object the new commits reach is here now (index-pack checks the pack's own objects, this the rest).
  const all = await git(["rev-list", "--objects", "--missing=error", refs[0], ...(prereqs.length ? ["--not", ...prereqs] : [])]);
  if (all.code !== 0) throw new Error("the agent's bundle is missing objects its commits need");
  return refs[0];
}

/**
 * The stage's outbox for pendulum/<issue>. `remote` is the repository's URL (GitHub's https URL; a path in tests),
 * `token()` the current write token (null for a remote that needs none), `agentEnv` the env the agent's commands run
 * with (its sandbox settings ride in it), `local` whether the local media cap applies, `sandboxed` whether the checkout
 * is an agent's sandboxed clone (the worker's, the reviewer's: box.restoreReadOnly), `srt` whether srt confines that
 * agent (local.mjs srtConfined), `deadlineAt` the stage's end (epoch
 * ms), which bounds every Git LFS hand-over, `readMaxBytes` the most Pendulum reads of one listing in its mirror (the
 * hand-over's tree reads; tests lower it). The mirror holds only what
 * GitHub has and what the agent's bundles brought: nothing of any other clone on the machine but `seed`'s.
 * `seed`: the git directory of a full clone of the repository that only Pendulum writes, its objects fetched from GitHub
 * (on Actions, the workflow's own checkout). The mirror borrows those objects (git alternates) and fetches only what is
 * newer (#909). A shallow seed is not used: its commits lack their parents.
 * `lfsStore`: the machine's Git LFS store for the repository (lfs-store.mjs), the directory every stage's Git LFS
 * download lands in and is read from; null for none (each stage downloads into its own mirror). Not given: the
 * repository's own under ~/.cache/pendulum in local mode (`local`, lfsStoreDir), none on a runner, which keeps nothing.
 * `lfsStallMs`: how long a stage waits for the store's lock while none of its objects arrives (LOCK_STALL_MS; tests
 * lower it). `recordDir`: in local mode, the stage's usage directory, where each network git command is named while it
 * runs (proc.mjs exec `record`), so a later start reaps one a killed stage left (local.mjs reapLeftRuns).
 */
export async function openOutbox({ base: tmpBase = tmpdir(), ...opts }) {
  const mirror = mkdtempSync(join(tmpBase, "mirror-"));
  const scratch = mkdtempSync(join(tmpBase, "outbox-"));
  try {
    return await outboxIn({ ...opts, mirror, scratch });
  } catch (e) {
    // An outbox that did not open leaves nothing behind (box.close is the caller's once it opens).
    rmSync(mirror, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    throw e;
  }
}

async function outboxIn({ branch, defaultBranch, checkout, remote, token = () => null, agentEnv = process.env, local = false, sandboxed = false, srt = false, protectedList = [], seed = null, toolchain = { paths: [], scripts: [], unresolved: [] }, toolchainPaths = [], setup = "", setupContext = {}, deadlineAt = Infinity, readMaxBytes = 64 * 1024 * 1024, mirror, scratch, networkOrigin = originOf(remote), lfsStore = local ? lfsStoreDir(remote) : null, lfsStallMs = LOCK_STALL_MS, recordDir = null }) {
  // Pendulum's own git sees the real history (no replace refs or grafts), none of the box's global or system config,
  // and no hook: it runs only here, never in the agent's checkout. Its proxy is the stage's Node fetch's (gitProxyEnv).
  const gitEnv = () => noReplace(addConfig({ PATH: process.env.PATH, HOME: mirror, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_PUSH: "1", LANG: "C", ...gitProxyEnv(process.env, remote), ...credentialEnv(token()) }, [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"]]));
  const git = (args, opts = {}) => exec("git", ["-C", mirror, ...args], { env: gitEnv(), maxBytes: 64 * 1024 * 1024, ...opts });
  git.dir = mirror;
  git.env = gitEnv;
  // The machine's Git LFS store for this repository (lfs-store.mjs), or null; one that cannot be made is not used.
  let shared = null;
  try {
    shared = lfsStore ? openLfsStore(lfsStore) : null;
  } catch {
    shared = null;
  }
  const must = async (args, opts) => {
    const r = await git(args, opts);
    if (r.code !== 0) throw commandFailed(`git ${args[0]} in Pendulum's mirror failed`, r);
    return r.stdout.trim();
  };
  // A network command of Pendulum's own leads a process group (proc.mjs exec `group`), so the stage's stop, its time
  // limit and its exit end git with everything it started (git-lfs, a remote helper), never git alone (#1073); named in
  // the stage's usage directory while it runs, so a stage killed outright (SIGKILL) leaves none for long.
  const NET = { group: true, record: local ? recordDir : null };
  // The stage's real end: its work deadline plus the exit's reserve (GIT_RETRY).
  const stageEnd = () => (Number.isFinite(Number(deadlineAt)) ? Number(deadlineAt) + GIT_RETRY.exitReserveMs : Infinity);
  /**
   * A git network command in the mirror, sent again on a transport failure (gitTransport) within GIT_RETRY and the
   * stage's end. `landed()`, asked after each wait, says the earlier try took effect after all (a push whose answer was
   * lost): then it is not sent again. Each retry is logged once with its try number; git's text is not logged here.
   * In a stage that waits outages out (network.mjs), a transport failure while the remote's host does not answer a probe
   * is no try: the command waits for the host (networkBack, which throws NetworkDown past the stage's limit) and goes
   * again, its bound started afresh. `networkOrigin`: the host probed, the remote's own (none for a path).
   */
  const remoteOrigin = networkOrigin;
  const net = async (what, args, { ref = null, landed = null } = {}) => {
    let end = Math.min(RETRY.now() + GIT_RETRY.maxWaitMs, stageEnd());
    // When a try first got no final answer (gitTransport), on OUTAGE's clock: an outage's start, should the push's
    // refusal path find GitHub not answering once the tries are spent.
    let failingSince = null;
    for (let n = 1; ; n += 1) {
      const r = await git(args, NET);
      if (gitTransport(r, ref)) failingSince ??= OUTAGE.now();
      r.failingSince = failingSince;
      if (r.code !== 0 && remoteOrigin && (waitingOutages() || stoppedWaiting()) && gitTransport(r, ref)) {
        const down = await unreachableNow([remoteOrigin]);
        // Stopped waiting: the stage ends on the outage (NetworkDown), never on a push refused for it.
        if (down && stoppedWaiting()) throw downFor(down.origin) ?? new NetworkDown({ ...down, since: OUTAGE.now() });
        if (down) {
          await networkBack(down.origin, down.code, { deadlineAt: stageEnd() });
          if (landed && (await landed().catch(() => false))) return { ...r, code: 0, landed: true };
          end = Math.min(RETRY.now() + GIT_RETRY.maxWaitMs, stageEnd());
          n -= 1;
          continue;
        }
      }
      if (r.code === 0 || n >= GIT_RETRY.tries || !gitTransport(r, ref)) return r;
      const wait = Math.round(RETRY.baseMs * 2 ** (n - 1) * (0.7 + 0.6 * RETRY.random()));
      if (RETRY.now() + wait > end) return r;
      log(`git ${what}: no final answer from the remote (exit ${r.code}); try ${n + 1} of ${GIT_RETRY.tries} in ${Math.ceil(wait / 1000)} s`);
      await RETRY.sleep(wait);
      if (landed && (await landed().catch(() => false))) return { ...r, code: 0, landed: true };
    }
  };
  const netMust = async (what, args) => {
    const r = await net(what, args);
    if (r.code !== 0) throw commandFailed(`git ${args[0]} in Pendulum's mirror failed`, r);
    return r.stdout.trim();
  };
  // A git command as the agent, in its checkout and its sandbox.
  // Replace refs and grafts are ignored there too, so the bundle carries the real history.
  const agentGitEnv = { ...agentEnv, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" };
  const agent = (args) => backend(agentGitEnv).sandbox.git(["git", "-C", checkout, ...args], agentGitEnv);

  await must(["init", "-q", "--bare"]);
  if (seed && existsSync(join(seed, "objects")) && !existsSync(join(seed, "shallow"))) writeFileSync(join(mirror, "objects", "info", "alternates"), `${join(seed, "objects")}\n`);
  await must(["config", "remote.origin.url", remote]);
  /** GitHub's head of a branch, read from the server (never a remote-tracking ref), or "" when it does not exist. */
  const serverHead = async (ref) => {
    const r = await net("ls-remote", ["ls-remote", "origin", `refs/heads/${ref}`]);
    if (r.code !== 0) throw commandFailed("the branch on GitHub could not be read", r);
    // ls-remote matches a pattern by its tail (refs/heads/x/refs/heads/<ref> too): only the exact ref counts.
    const line = r.stdout.split("\n").map((l) => l.split("\t")).find(([, name]) => name === `refs/heads/${ref}`);
    return line && /^[0-9a-f]{40,64}$/.test(line[0]) ? line[0] : "";
  };
  // git cannot hold pendulum/<issue> beside pendulum/<issue>/<anything> (a ref is a file or a directory, not both): an
  // earlier tool's branches under that name block every push. Found here, before any harness spend.
  const under = await net("ls-remote", ["ls-remote", "--heads", "origin", `${branch}/*`]);
  const colliding = under.code === 0 ? under.stdout.split("\n").map((l) => l.split("\t")[1]).filter(Boolean).map((r) => r.replace(/^refs\/heads\//, "")) : [];
  if (colliding.length) {
    const e = new Error(`branch ${branch} cannot be created: ${colliding.join(", ")} exist${colliding.length > 1 ? "" : "s"} on origin (delete or rename them)`);
    e.code = "ref-collision";
    throw e;
  }
  await netMust("fetch", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`]);
  let expected = await serverHead(branch);
  if (expected) await netMust("fetch", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  // The default branch's head as Pendulum last fetched it: the stage's start, moved on by box.refresh (a re-fetch) and by
  // catchUp (the tip it merged into the branch). Either way it is a head GitHub's default branch had.
  let base = await must(["rev-parse", `refs/remotes/origin/${defaultBranch}`]);
  // What this stage answers for starts at the head GitHub had before any harness ran.
  const start = expected || base;

  const box = {
    mirror,
    start,
    base,
    resumed: !!expected,
    expected: () => expected,
    failed: false,
    error: "",
    errorKind: "",
    // The Block's cause for a fix-scope refusal the fence check could not judge (`pendulum`, `outage`), else null.
    errorCause: null,
    // The fence check (fence-check.mjs openFenceCheck), set by the stage once its decider exists; null: none asked.
    fenceCheck: null,
    // Called after a push that moved the branch onto the default branch, with `{from, to, onto, how}` (box.push); set by
    // the stage (updates.mjs moveRecorder). Null: none recorded.
    onMoved: null,
    // The Git LFS refusal check (lfs.mjs openLfsCheck), set by the stage beside the fence check; null: none asked.
    lfsCheck: null,
    lfsRefused: false,
    // What the repository's .lfsconfig left out of the checkout at its last hand-over, {files, bytes}, or null (#1074).
    lfsLeftOut: null,
    head: null,
    conflicts: [],
    git,
    // The identity of the merge commits Pendulum makes in the mirror (catchUp); the stage sets its bot's.
    author: { name: "pendulum[bot]", email: "pendulum[bot]@users.noreply.github.com" },
    // Set by the last push: Pendulum's merge of the default branch ({default, paths}), a conflict with it, and whether
    // the checkout took the merge.
    merged: null,
    conflict: null,
    synced: true,
    // Why the last push's Git LFS hand-over (its catch-up merge, or the default branch it conflicts with) fell short, or "".
    lfsWarning: "",
  };
  // New-branch conflicts with the default branch seen so far (catchUp): the second is refused.
  let conflicts = 0;
  // The catch-up merges (catchUp) this outbox pushed, by commit id: a validated head that is one of them is Pendulum's
  // own merge, not the agent's change (box.caughtUp).
  const catchUps = new Set();
  // A merge of Pendulum's the checkout could not take (box.synced false): {from: the agent's head it was made from, to:
  // the merge pushed}. The next push builds on that merge instead of making a fresh one that would replace it.
  let unsynced = null;
  // `kind`: what refused it, for a caller that names it apart ("protected", "fix-scope", "lfs-quota": GitHub's Git LFS
  // refused the upload for its quota or storage; "" for anything else).
  const refuse = (reason, { lfs = false, kind = "", cause = null } = {}) => {
    box.failed = true;
    box.error = reason;
    box.errorKind = kind;
    box.errorCause = cause;
    box.lfsRefused = lfs;
    return false;
  };

  /**
   * Take the agent's HEAD into the mirror as refs/heads/incoming (Pendulum's HEAD there). Returns its sha. A head the
   * mirror already has (GitHub's, or an earlier bundle's) needs no bundle; any other arrives in one.
   */
  const take = async () => {
    const said = (await exec(...agent(["rev-parse", "--verify", "HEAD^{commit}"]), { env: agentGitEnv })).stdout.trim();
    if (!SHA.test(said)) throw new Error("the checkout has no commit at HEAD");
    let head = said;
    if ((await git(["cat-file", "-e", `${said}^{commit}`])).code !== 0) {
      const file = join(scratch, `${Date.now()}.bundle`);
      const nots = [expected, base].filter(Boolean);
      const [cmd, args] = agent(["bundle", "create", "-", "HEAD", ...(nots.length ? ["--not", ...nots] : [])]);
      let r = await pipeToFile(cmd, args, { env: agentGitEnv, file, cap: 4 * 1024 ** 3 });
      if (r.code !== 0 && !r.over) {
        // The checkout lacks a commit named in --not (a rewritten branch): the whole history then.
        rmSync(file, { force: true });
        const [c2, a2] = agent(["bundle", "create", "-", "HEAD"]);
        r = await pipeToFile(c2, a2, { env: agentGitEnv, file, cap: 4 * 1024 ** 3 });
      }
      if (r.over) throw new Error("the branch's bundle is over 4 GB");
      if (r.code !== 0) throw commandFailed("the agent could not bundle its branch", r);
      head = await indexBundle(file, git);
      rmSync(file, { force: true });
    }
    await must(["update-ref", "refs/heads/incoming", head]);
    await must(["symbolic-ref", "HEAD", "refs/heads/incoming"]);
    return head;
  };

  /**
   * Hand the agent's checkout what the mirror has (the default branch, and the Objective's branch as GitHub has it, or
   * `extra` commits Pendulum made) as a bundle on a pipe, fetched into its remote-tracking refs inside its sandbox.
   * Pendulum never fetches into the checkout itself.
   */
  box.feed = async (extra = {}) => {
    const refs = [`refs/remotes/origin/${defaultBranch}`, ...(expected ? [`refs/remotes/origin/${branch}`] : [])];
    for (const [name, sha] of Object.entries(extra)) {
      await must(["update-ref", `refs/pendulum/${name}`, sha]);
      refs.push(`refs/pendulum/${name}`);
    }
    const known = (await exec(...agent(["rev-parse", "--verify", "-q", `refs/remotes/origin/${defaultBranch}^{commit}`]), { env: agentGitEnv })).stdout.trim();
    const nots = SHA.test(known) && (await git(["cat-file", "-e", `${known}^{commit}`])).code === 0 ? ["--not", known] : [];
    let bundle = await git(["bundle", "create", "-q", "-", ...refs, ...nots], { encoding: "buffer", maxBytes: 4 * 1024 ** 3 });
    // Nothing new since what the checkout has: an empty bundle is refused, so the refs alone go over.
    if (bundle.code !== 0) bundle = await git(["bundle", "create", "-q", "-", ...refs], { encoding: "buffer", maxBytes: 4 * 1024 ** 3 });
    if (bundle.code !== 0) throw new Error(`the mirror could not bundle ${refs.join(", ")}`);
    const script = 'f="$(mktemp)" && cat > "$f" && git -C "$1" fetch -q --no-tags --update-head-ok "$f" "+refs/remotes/origin/*:refs/remotes/origin/*" "+refs/pendulum/*:refs/pendulum/*"; rc=$?; rm -f "$f"; exit $rc';
    const r = await exec(...backend(agentGitEnv).sandbox.git(["sh", "-c", script, "sh", checkout], agentGitEnv), { env: agentGitEnv, input: bundle.stdout });
    if (r.code !== 0) throw commandFailed("the checkout could not take the default branch", r);
    return base;
  };

  /** A git command in the agent's checkout, in its sandbox (sandbox.git): what Pendulum needs done there, done as the agent. */
  box.agentGit = (args, opts = {}) => exec(...agent(args), { env: agentGitEnv, ...opts });
  // One that moves HEAD or writes the working tree: no Git LFS smudge (lfs.mjs noSmudge); the media comes by lfsHandOver.
  const agentMove = (inner) => exec(...backend(agentGitEnv).sandbox.git(noSmudge(inner), agentGitEnv), { env: agentGitEnv });

  /**
   * With `sandboxed` (an agent's clone, whose sandbox keeps the read-only paths unwritable: the worker's and the
   * reviewer's, never a developer's own clone that `pendulum deliver` pushes from): those paths (local.mjs
   * readOnlyRules, `srt` as local.mjs srtConfined says for the stage's harness) put back as the checkout's HEAD has them
   * now, whatever moved HEAD there (local.mjs restoreToHead, #869), before each validation pass that reads the working
   * tree and before Pendulum moves the checkout itself. Null without it. Resolves {restored, unstaged}; rejects when git
   * fails, never throws.
   */
  box.restoreReadOnly = sandboxed ? async () => restoreToHead(checkout, (inner, o = {}) => exec(...backend(agentGitEnv).sandbox.git(inner, agentGitEnv), { env: agentGitEnv, ...o }), { cwd: restoreCwd(checkout, agentGitEnv), srt }) : null;

  /**
   * Put the agent's checkout on the Objective's branch at `ref` (a ref feed handed over), exactly as that commit has it.
   * Local mode keeps one clone per Objective between stages and runs, so a resumed run meets what an earlier one left
   * there: changed or staged files, untracked files the branch now tracks, a rebase, merge or cherry-pick it stopped. That
   * is Pendulum's own working copy and nothing in it was pushed, so it is discarded (a rebase or cherry-pick quit, the
   * checkout forced, which ends a merge) rather than refusing the switch. Untracked files out of the branch's way stay
   * (local.mjs prepareClone clears them at stage start). Git LFS files are left as pointers (lfs.mjs noSmudge): the caller hands the media over next (lfsSetup, lfsHandOver).
   * Returns {code, error}: error is git's own cause (gitError), "" on success.
   */
  box.putOn = async (ref) => {
    const script = 'git -C "$1" rebase --quit >/dev/null 2>&1; git -C "$1" cherry-pick --quit >/dev/null 2>&1; exec git -C "$1" checkout -q -f -B "$2" "$3"';
    const r = await agentMove(["sh", "-c", script, "sh", checkout, branch, ref]);
    return { code: r.code, error: r.code === 0 ? "" : gitError(r.stderr) || `exit ${r.code}` };
  };

  /**
   * Start the rebase of the checkout's branch onto the default branch as fetched in the checkout itself, in Pendulum's
   * git sandbox (sandbox.git), which can write the paths the agent's sandbox keeps read-only (#928): the default branch's
   * files there are written (Git LFS files as pointers, then the default branch's media handed over: lfsHandOver), and
   * the rebase stops on its conflicts for the conflict pass to resolve and continue. With `merge` (the branch holds a
   * merge commit, box.merging), a merge of the default branch instead, stopped the same way for the pass to commit.
   * {started: true, warning} when it stopped so, with paths unmerged; else a rebase or merge it left is aborted
   * ({started: false}) and the pass rebases (or merges) as before.
   */
  box.startRebase = async ({ merge = false } = {}) => {
    const op = merge ? "merge" : "rebase";
    const onto = `refs/remotes/origin/${defaultBranch}`;
    await agentMove(["git", "-C", checkout, "-c", "core.hooksPath=/dev/null", ...(merge ? ["merge", "-q", "--no-edit", "--no-commit", onto] : ["rebase", "-q", "--no-autostash", onto])]);
    if (!(await box.inProgress()).ops.includes(op)) return { started: false, warning: "" };
    const u = await box.agentGit(["diff", "--name-only", "--diff-filter=U", "-z"]);
    if (u.code === 0 && u.stdout.split("\0").some(Boolean)) return { started: true, warning: (await box.lfsHandOver(null).catch(() => ({ warning: "Git LFS objects could not be handed to the checkout" }))).warning };
    await box.agentGit([op, "--abort"]);
    return { started: false, warning: "" };
  };

  /**
   * The git operations left in progress in the agent's checkout (a stopped rebase, a merge, a cherry-pick, a revert),
   * read in its sandbox: its HEAD is then part of the work, not the branch. {ops} (empty when none), or {ops: [], code}
   * with the check's exit code when it could not run: what the checkout holds is then unknown.
   */
  box.inProgress = async () => {
    const script = 'cd "$1" || exit 3; for p in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do f="$(git rev-parse --git-path "$p")" || exit 3; if [ -e "$f" ]; then echo "$p"; fi; done';
    const r = await exec(...backend(agentGitEnv).sandbox.git(["sh", "-c", script, "sh", checkout], agentGitEnv), { env: agentGitEnv }).catch(() => ({ code: null, stdout: "" }));
    if (r.code !== 0) return { ops: [], code: r.code ?? "none" };
    const ops = { "rebase-merge": "rebase", "rebase-apply": "rebase", MERGE_HEAD: "merge", CHERRY_PICK_HEAD: "cherry-pick", REVERT_HEAD: "revert" };
    return { ops: [...new Set(String(r.stdout).split("\n").map((l) => ops[l.trim()]).filter(Boolean))] };
  };

  /**
   * The `paths` that `rev`'s tree (the default branch's as fetched, by default) gives attribute `attr`, each with its
   * value there (`set` for a bare one, `unset` for `-<attr>`), read by git itself (`git check-attr --source`, git 2.40)
   * in Pendulum's mirror, so no .gitattributes of the branch or setting of the agent's checkout counts. A Map; a path
   * whose attribute is unspecified is not in it. Null when git cannot read it; an empty Map for no paths, or no commit `rev`.
   */
  box.attributes = async (paths, attr, rev = base) => {
    const list = [...new Set(paths)].filter(Boolean);
    if (!list.length || !SHA.test(String(rev || ""))) return new Map();
    const r = await git(["check-attr", `--source=${rev}`, "-z", "--stdin", attr], { input: list.map((p) => `${p}\0`).join("") });
    if (r.code !== 0) {
      log(`${attr} paths: git check-attr exited ${r.code}`);
      return null;
    }
    // `<path> NUL <attribute> NUL <value> NUL` each.
    const f = r.stdout.split("\0");
    const out = new Map();
    for (let i = 0; i + 2 < f.length; i += 3) if (f[i + 2] !== "unspecified") out.set(f[i], f[i + 2]);
    return out;
  };

  /** The `paths` that `rev`'s tree declares generated (box.attributes, GENERATED_ATTR set or given a value): a Set; empty when git cannot read it. */
  box.generated = async (paths, rev = base) => {
    const declared = await box.attributes(paths, GENERATED_ATTR, rev);
    return new Set([...(declared ?? [])].filter(([, v]) => v !== "unset").map(([p]) => p));
  };

  /**
   * The paths the branch's change touches, read in Pendulum's mirror: the agent's HEAD taken into it (take), against its
   * merge base with `rev` (the default branch as fetched, by default). {head, paths}; null when it cannot be read. The
   * checkout's own view of the default branch plays no part (one that could not take a merge of it, `synced` false).
   */
  box.touched = async (rev = base) => {
    const head = await take().catch(() => "");
    if (!head) return null;
    const r = await git(["diff", "--name-only", "--no-renames", "-z", `${rev}...${head}`]);
    return r.code === 0 ? { head, paths: r.stdout.split("\0").filter(Boolean) } : null;
  };

  /** Save only committed source for a fresh validation; all agent reads run inside its sandbox. No push or passing receipt. */
  box.keepInterruptedSource = async (anchor, bundle, inherited = false) => {
    const on = await box.agentGit(["symbolic-ref", "-q", "HEAD"]);
    if (on.code !== 0 || on.stdout.trim() !== `refs/heads/${branch}`) return null;
    const progress = await box.inProgress();
    if (progress.code || progress.ops.length) return null;
    const state = await box.agentGit(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
    if (state.code !== 0 || state.truncated || state.readError) throw commandFailed("could not check the interrupted source", state);
    const dirty = state.stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3));
    const generated = await box.generated(dirty, base);
    if (dirty.some((path) => !generated.has(path))) return null;
    if (inherited && existsSync(bundle)) {
      const saved = await must(["bundle", "list-heads", bundle, "refs/heads/incoming"]);
      const [head, ref] = saved.split(" ");
      if (!SHA.test(head) || ref !== "refs/heads/incoming") return null;
      const here = await box.agentGit(["rev-parse", "--verify", "HEAD^{commit}"]);
      if (here.code !== 0 || ![head, anchor].includes(here.stdout.trim())) return null;
      await must(["fetch", "-q", "--no-tags", bundle, "+refs/heads/incoming:refs/pendulum/qualification-source"]);
      if ((await git(["merge-base", "--is-ancestor", anchor, head])).code !== 0) return null;
      return { head, tree: await must(["rev-parse", `${head}^{tree}`]) };
    }
    const head = await take();
    if (head === anchor || (await git(["merge-base", "--is-ancestor", anchor, head])).code !== 0) return null;
    const change = await git(["diff", "--name-only", "--no-renames", "-z", anchor, head]);
    if (change.code !== 0 || change.truncated || change.readError) throw commandFailed("could not read the interrupted commit", change);
    const changed = change.stdout.split("\0").filter(Boolean);
    if (protectedTouched(changed, protectedList).length) return null;
    const guard = await box.setupFiles();
    if (guard) {
      const links = await guardLinks(guard.files, await treeIo(head));
      if (guard.unresolved.length || links.unresolved.length) return null;
      if (changed.some((path) => [...guard.files, ...links.paths].some((entry) => guardCovers(entry, path)))) return null;
      if ((await scriptsMoved(changed, anchor, head, guard.scripts)).length) return null;
    }
    const artifacts = await box.generated(changed, base);
    if (!changed.length || artifacts.size) return null;
    // take() installed this exact commit in the fsck-checked private mirror. The private bundle survives its cleanup.
    if (!existsSync(bundle)) await must(["bundle", "create", bundle, "refs/heads/incoming", `^${anchor}`]);
    const pinned = await must(["bundle", "list-heads", bundle, "refs/heads/incoming"]);
    if (pinned !== `${head} refs/heads/incoming`) return null;
    return { head, tree: await must(["rev-parse", `${head}^{tree}`]) };
  };

  /**
   * What a send-back's conflict pass left in the checkout, read before anything of it is pushed: why it is not the
   * branch at `from` rebased onto `onto` (the default branch's head Pendulum's own rebase conflicted on), or "" when it
   * is. Not: a rebase, merge or cherry-pick left in progress (HEAD is then the default branch plus some of the commits);
   * a head that does not contain `onto` (the conflict pass gave up); or the branch's change not kept in it (keptLeft,
   * on content; with no `judge`, a stage with no decider, commitsLeft first). Read on git's exit codes and fields only.
   * `box.rebaseNote`: a path the branch's commits changed and undid, which the head changes anyway (unsettled `undone`),
   * and a file the branch adds that the conflict pass renamed and kept (keptLeft), said for the progress comment, never a
   * Block; "" when none. `regenerate` (the repository has a regeneration
   * command): a path `onto` declares generated is not checked, and `box.regenerated` lists each one left out.
   * `box.rebaseLost` (#763): when every path not kept is named for a hunk the decision model judged surely lost, or judged
   * under its floor (keptLeft, #830), each such hunk for the corrective pass (worker.mjs sendBackGuard); else [].
   * `box.rebaseBehind` (#1200): the head read, when nothing is in progress and it does not contain `onto` (the pass left
   * the branch off the default branch), for the conflict pass Pendulum starts on it (sendBackGuard `rejoin`); else "".
   */
  box.rebaseLeft = async ({ from, onto, judge = null, maxMs = JUDGE_MAX_MS, regenerate = false }) => {
    box.rebaseNote = "";
    box.rebaseHead = "";
    box.rebaseBehind = "";
    box.regenerated = [];
    box.rebaseLost = [];
    const busy = await box.inProgress();
    if (busy.code !== undefined) return `Pendulum could not check the checkout for a rebase left in progress (exit ${busy.code})`;
    if (busy.ops.length) return `the conflict pass left a ${busy.ops.join(" and ")} in progress`;
    let head;
    try {
      head = await take();
    } catch (e) {
      return `the checkout's head could not be read: ${e.message}`;
    }
    if ((await git(["merge-base", "--is-ancestor", onto, head])).code !== 0) {
      box.rebaseBehind = head;
      return "the branch it left is not rebased onto it";
    }
    // A finished rebase onto the base: what box.setAside keeps when the check stops it.
    box.rebaseHead = head;
    let open;
    try {
      open = await unsettled({ from, onto, head });
    } catch (e) {
      log(`rebase check: ${String(e?.message || e).slice(0, 200)}`);
      // Key-less, the commit match needs no merge-tree (a git before 2.40 included).
      if (!judge) return commitsLeft({ from, onto, head });
      return `Pendulum could not compare the rebased branch with the branch before it${e?.why ? `: ${e.why}` : ""}`;
    }
    box.rebaseNote = open.undone?.length ? `the branch's commits changed ${listed(open.undone)} and undid it, yet the head changes ${open.undone.length > 1 ? "them" : "it"}: an extra change for the review, not a loss` : "";
    // Declared generated paths (box.generated, as `onto` declares them) are no hunk's to judge: the conflict pass takes
    // the base's side of them and the repository's command writes them again (worker.mjs, checkout.mjs runRegeneration).
    if (regenerate && open.paths.length) {
      const declared = await box.generated(open.paths, onto);
      box.regenerated = open.paths.filter((p) => declared.has(p));
      open.paths = open.paths.filter((p) => !declared.has(p));
    }
    if (!open.paths.length) return "";
    try {
      const left = await keptLeft({ ...open, from, judge, maxMs });
      // No decision model (no gateway key) and a path not exactly the branch's: the commits are matched as before,
      // so no stage without a decider Blocks a rebase the commit match passes.
      return left ?? (await commitsLeft({ from, onto, head }));
    } catch (e) {
      log(`rebase check: ${String(e?.message || e).slice(0, 200)}`);
      return judge ? "Pendulum could not compare the rebased branch with the branch before it" : commitsLeft({ from, onto, head });
    }
  };

  /**
   * Where the head may not keep the branch's change, decided on trees, with git's rename detection: the branch's net
   * change (its merge base with `onto` to `from`, merges included) replayed onto `onto` (`replayed`). Every path that
   * replay changes or conflicts on is the branch's; one is settled when that change merged into the head (with `onto`
   * as the base) changes nothing there. {paths, old, head, onto, replayed, stages (the replay's conflict entries)}:
   * `paths` every path the replay conflicted on and every path the merge changes or conflicts on (wherever git's
   * rename detection put it), so nothing of the branch's change is left out. None when the head is the replay.
   * `undone`: paths the branch's commits changed with no net change, which the head changes (not among `paths`).
   */
  const unsettled = async ({ from, onto, head }) => {
    const one = async (args, what) => {
      const r = await git(args);
      const v = r.code === 0 ? String(r.stdout).trim() : "";
      if (!v) throw new Error(`${what}: git ${args[0]} exited ${r.code}`);
      return v;
    };
    const old = await one(["merge-base", from, onto], "no merge base");
    const headTree = await one(["rev-parse", "--verify", `${head}^{tree}`], "the head's tree");
    const replayed = await replay(git, { from: old, onto, theirs: from });
    if (!replayed.tree) throw await mergeTreeFailed(replayed.code);
    if (replayed.clean && replayed.tree === headTree) return { paths: [], undone: [] };
    // The replay as a commit on `onto`, so git merges it into the head like any branch.
    const ident = { GIT_AUTHOR_NAME: "pendulum", GIT_AUTHOR_EMAIL: "pendulum@localhost", GIT_COMMITTER_NAME: "pendulum", GIT_COMMITTER_EMAIL: "pendulum@localhost" };
    const commit = await git(["commit-tree", replayed.tree, "-p", onto, "-m", "replay"], { env: { ...gitEnv(), ...ident } });
    if (commit.code !== 0 || !SHA.test(commit.stdout.trim())) throw new Error(`git commit-tree exited ${commit.code}`);
    const merged = await replay(git, { from: onto, onto: head, theirs: commit.stdout.trim() });
    if (!merged.tree) throw await mergeTreeFailed(merged.code);
    const names = async (a, b) => {
      const r = await git(["diff", "--name-only", "--no-renames", "-z", a, b]);
      if (r.code !== 0) throw new Error(`git diff exited ${r.code}`);
      return r.stdout.split("\0").filter(Boolean);
    };
    // What merging the branch's change into the head would still change: not in the head.
    const moved = new Set([...merged.conflicts, ...(await names(merged.tree, head))]);
    const paths = [...new Set([...replayed.conflicts, ...moved])].sort();
    // Paths a commit of the branch (merges aside) changed while its net change leaves them as the base has them, and the
    // head differs there.
    const touched = await git(["log", "--format=", "--name-only", "--no-renames", "--no-merges", "-z", `${old}..${from}`]);
    if (touched.code !== 0) throw new Error(`git log exited ${touched.code}`);
    const net = new Set(await names(onto, replayed.tree));
    const differs = new Set(await names(replayed.tree, head));
    const undone = [...new Set(touched.stdout.split("\0").map((l) => l.replace(/^\n+/, "")).filter(Boolean))].filter((p) => !net.has(p) && differs.has(p) && !paths.includes(p)).sort();
    return { paths, undone, old, head, onto, replayed, merged, stages: replayed.stages, mergeConflicts: new Set(merged.conflicts) };
  };

  /** Why a merge-tree failed, as an error with `why` for the Block: git's exit code, and its version under 2.40. */
  const mergeTreeFailed = async (code) => {
    const v = await gitVersion(git);
    const e = new Error(`git merge-tree exited ${code}`);
    e.why = v && !gitAtLeast(v, MERGE_BASE_GIT) ? `git ${v.join(".")} has no \`git merge-tree --merge-base\` (git ${MERGE_BASE_GIT.join(".")} or later)` : `git merge-tree exited ${code}`;
    return e;
  };

  /** A path's entry in `tree` as `<mode> <object id>` (a file, a symlink or a submodule's commit), "" when it has none. */
  const treeEntry = async (tree, p) => {
    const r = await git(["--literal-pathspecs", "ls-tree", "-z", tree, "--", p]);
    if (r.code !== 0) throw new Error(`git ls-tree exited ${r.code}`);
    const m = r.stdout.split("\0").map((l) => /^(\d+) (?:blob|commit) ([0-9a-f]+)\t(.+)$/s.exec(l)).find((x) => x && x[3] === p);
    return m ? `${m[1]} ${m[2]}` : "";
  };

  /**
   * #1182: before a send-back's conflict pass is checked (worker.mjs sendBackGuard), each file the branch adds (none at
   * its merge base with `onto`, one at `from`) that `onto` does not have is put back exactly as the branch has it, where
   * the head the pass left has it otherwise or not at all: no conflict of the default branch's touches it, so the pass
   * had nothing of it to resolve, and it is never a hunk for the decision model. A file the pass renamed past a name the
   * default branch added (renamedIn, #673) stays where the pass put it. A file the branch moved is not one it adds: git
   * pairs the rename as the rebase does, which carries the default branch's edits of it to the new name. One commit of
   * Pendulum's (`box.author`) on that head, the checkout put on it. The paths put back, [] for none; nothing is done
   * while a rebase or merge is in progress, or on a head that does not contain `onto`, which the check stops anyway.
   */
  box.keepAdded = async ({ from, onto }) => {
    const busy = await box.inProgress();
    if (busy.code !== undefined || busy.ops.length) return [];
    const head = await take();
    if ((await git(["merge-base", "--is-ancestor", onto, head])).code !== 0) return [];
    const old = await must(["merge-base", from, onto]);
    const added = (await must(["diff", "--name-only", "-M", "--diff-filter=A", "-z", old, from])).split("\0").filter(Boolean);
    const off = [];
    for (const p of added) {
      if (await treeEntry(onto, p)) continue;
      const want = await treeEntry(from, p);
      const now = await treeEntry(head, p);
      if (now !== want) off.push({ p, want, now });
    }
    const gone = off.filter((x) => !x.now).map((x) => x.p);
    const moved = gone.length ? await renamedIn({ paths: gone, old, head, onto, replayed: { tree: from }, stages: new Map(), entry: treeEntry }) : new Map();
    const put = off.filter((x) => !moved.has(x.p));
    if (!put.length) return [];
    const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, `kept-${process.pid}-${Date.now()}.index`) };
    let sha;
    try {
      if ((await git(["read-tree", head], { env })).code !== 0) throw new Error("git read-tree failed");
      const rows = put.map(({ p, want }) => `${want.split(" ")[0]} ${want.split(" ")[1]}\t${p}\0`).join("");
      if ((await git(["update-index", "--add", "-z", "--index-info"], { env, input: rows })).code !== 0) throw new Error("git update-index failed");
      const w = await git(["write-tree"], { env });
      if (w.code !== 0) throw new Error(`git write-tree exited ${w.code}`);
      const tree = w.stdout.trim();
      const { name, email } = box.author;
      const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
      const c = await git(["commit-tree", tree, "-p", head, "-m", `Keep the files ${branch} adds as it has them`], { env: { ...gitEnv(), ...who } });
      sha = c.stdout.trim();
      if (c.code !== 0) throw new Error(`git commit-tree exited ${c.code}`);
    } finally {
      rmSync(env.GIT_INDEX_FILE, { force: true });
    }
    const on = await box.putOnFromMirror("kept-added", sha);
    if (on.code !== 0) throw new Error(`the checkout could not be put on ${sha.slice(0, 7)}: ${on.error}`);
    if (on.warning) log(`warning: ${on.warning}`);
    return put.map((x) => x.p);
  };

  /**
   * Each open path (unsettled) decided: kept when the head has exactly the branch's entry, blob and mode (a path the
   * replay conflicted on: as the branch left it; any other: as replayed). Exactly not kept: the same blob with another
   * mode, a binary or Git LFS file, or a path the head moved or removed where git cannot merge the branch's change into
   * it. A file the branch adds (one hunk from no line) is decided on its lines: not kept when the head has no such file,
   * kept when the default branch has none there and the head's file holds every line of it (kept.mjs linesHeld, a
   * multiset of exact lines), else judged. Any other text file goes to `judge` (kept.mjs), JUDGE_AT_ONCE questions at a
   * time, at most JUDGE_MAX_PATHS paths and `maxMs` (JUDGE_MAX_MS) in all; past either it is not judged. A hunk whose own
   * question is over JUDGE_PATH_MAX_BYTES is kept when it removes no line and the head's file holds each line it adds as
   * many times as the branch's file does; any other is not judged, naming the path with that hunk, the other hunks
   * unasked. A hunk the model judges surely lost on a replay conflict, whose every `-U0` change removes or replaces lines
   * the default branch also changed since the base, is asked whether that made it moot (MOOT_QUESTION). The branch's change is,
   * for a replay conflict, its side from their base; for a path where merging the branch's change into the head
   * conflicts, its side of that merge; for any other path, what that merge would still change there. Its hunks are judged
   * against the head's file, whole or around each hunk (kept.mjs hunkView): all in one question, or in groups packed in
   * order up to JUDGE_PATH_MAX_BYTES; a group not kept asks each of its hunks alone; a path is kept when every group is.
   * A change with no hunk is decided exactly. A file the branch adds that the conflict pass renamed (renamedIn) is
   * decided at its new name as the branch adding it, the question naming the old one. Returns "" or why, naming each
   * path not kept (with its new name, for a moved one), the branch's commits that changed it, the first hunk not kept
   * and why; null, with no `judge`, when a path is not exactly the branch's. A moved file kept is added to
   * `box.rebaseNote`, naming both paths. Before any question, a hunk of a replay conflict or of a conflict of the merge
   * into the head whose change git's merge finds in the head's file already, at line or sentence grain (sentences.mjs
   * holdsChange, #830), is kept. When each path not kept is named for a hunk judged surely lost (`lost` at the floor, not
   * moot) or judged under the floor (#830), the path's other hunks are asked alone too, and `box.rebaseLost` lists every
   * hunk of those paths judged so, each {path (the head's name), at, of, header, text, merged,
   * view: the head's lines around where it applies (kept.mjs hunkView), null when the head has no such file}.
   */
  const keptLeft = async ({ paths, old, head, onto, replayed, merged, stages, mergeConflicts, from, judge, maxMs = JUDGE_MAX_MS }) => {
    const empty = await git(["hash-object", "-t", "blob", "-w", "--stdin"], { input: "" });
    if (empty.code !== 0) throw new Error(`git hash-object exited ${empty.code}`);
    const none = empty.stdout.trim();
    const entry = treeEntry;
    const oid = (e) => (e ? e.split(" ")[1] : "");
    const mode = (e) => (e ? e.split(" ")[0] : "");
    // Anything but a regular file (a submodule's commit, a symlink): decided on its mode and object id alone.
    const plain = (e) => !e || mode(e) === "100644" || mode(e) === "100755";
    // A blob git reads as binary (a NUL in its first 8000 bytes, git's own test) or a Git LFS pointer.
    const binary = async (e) => {
      if (!e) return false;
      const r = await git(["cat-file", "blob", oid(e)], { encoding: "buffer", maxBytes: 8000 });
      const b = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout || ""));
      return b.includes(0) || !!parsePointer(b.toString("utf8"));
    };
    // git's diff of two blobs, its headers naming path `p` where git names the blob ids.
    const diff = async (a, b, p, { extra = [], max = JUDGE_MAX_BYTES } = {}) => {
      const ids = [oid(a) || none, oid(b) || none];
      const r = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...extra, ...ids], { maxBytes: max });
      if (r.code !== 0 && !r.truncated) throw new Error(`git diff exited ${r.code}`);
      if (r.truncated) return null;
      const head = (l) => /^(diff --git |--- |\+\+\+ )/.test(l);
      return r.stdout
        .split("\n")
        .map((l) => (head(l) ? ids.reduce((x, id) => x.replaceAll(id, () => p), l) : l))
        .join("\n");
    };
    const movedTo = await renamedIn({ paths, old, head, onto, replayed, stages, entry });
    // Each path decided exactly where it can be; the rest queued for the decision model.
    const verdicts = new Map();
    const prepare = new Map();
    // The head's entries at the replay's conflicted paths, read once when a rename conflict needs them.
    let held = null;
    // A moved file kept: said on the progress comment, naming both paths.
    const movedKept = [];
    // #740: a hunk the default branch made moot (judgePath settle): said on the progress comment too.
    const mooted = [];
    // #763: each hunk judged surely lost and not moot, or under the floor (#830), with the path's reason it was named under
    // (judgePath settle); and for a path named for one, the rest of its hunks asked alone, so the corrective pass is told
    // every one.
    const sure = [];
    const sweeps = new Map();
    for (const p of paths) {
      const st = stages.get(p);
      const theirs = st ? st[3] || "" : await entry(replayed.tree, p);
      const at = movedTo.get(p);
      const now = await entry(head, at ?? p);
      if (now === theirs) {
        if (at) movedKept.push(`${p} to ${at}`);
        continue;
      }
      if (!judge) return null;
      const exact = await (async () => {
        // A name only the branch's side has in a replay conflict (the branch renamed the file where the default branch
        // renamed it too): kept when the head holds exactly that file under another name of the conflict.
        if (st && st[3] && !st[1] && !st[2]) {
          held ??= new Set(await Promise.all(replayed.conflicts.filter((q) => q !== p).map((q) => entry(head, q))));
          if (held.has(st[3])) return "";
        }
        // The file mode, apart from the content: the mode the branch's change sets (a replay conflict: its side's, when
        // it changed it; a path git merged into the head: the merge's), against the head's.
        const changed = (to, from) => (mode(to) !== mode(from) ? mode(to) : "");
        const meant = st ? changed(st[3], st[1]) : mergeConflicts.has(p) ? changed(theirs, await entry(onto, p)) : mode(await entry(merged.tree, p));
        if (now && meant && mode(now) !== meant) return `its file mode is ${mode(now)}, the branch's change makes it ${meant}`;
        if (oid(now) && oid(now) === oid(theirs)) return "";
        const ours = st ? st[2] || "" : await entry(onto, p);
        // The base the branch's change is read from (below): a replay conflict's, or a conflict of the merge into the head.
        const base = st ? st[1] || "" : mergeConflicts.has(p) ? merged.stages.get(p)?.[1] || "" : "";
        if (![theirs, now, ours, base].every(plain)) return "a submodule or symlink that is not the branch's version";
        if ((await binary(theirs)) || (await binary(now)) || (await binary(ours)) || (await binary(base))) return "a binary or Git LFS file that is not the branch's version";
        // git cannot merge the branch's change into the head's file: nothing to judge.
        if (!st && !theirs && mergeConflicts.has(p)) return now && (await entry(onto, p)) ? "the branch deletes it, and the head keeps it with edits git cannot merge that deletion into" : "the head renamed or removed it where git cannot merge the branch's change into it";
        return null;
      })();
      if (exact !== null) {
        if (exact) verdicts.set(p, exact);
        else if (at) movedKept.push(`${p} to ${at}`);
        continue;
      }
      // The branch's change to the path, as two entries: for a file the conflict pass moved, the branch adding it; for a
      // conflict of the replay, its side from their base; for a conflict of merging it into the head, its side of that
      // merge (wherever git's rename detection put it); for any other path, the head's file to what that merge leaves
      // (`merged`: what it would still change).
      const ms = !st && mergeConflicts.has(p) ? merged.stages.get(p) : null;
      const change = at ? { before: "", after: theirs } : st ? { before: st[1] || "", after: st[3] || "" } : ms ? { before: ms[1] || "", after: ms[3] || "" } : { before: now, after: await entry(merged.tree, p), merged: true };
      // #740: for a replay conflict on a file the base had, the base and the default branch's side, so a hunk not kept
      // whose every changed line the default branch changed too can be asked whether that made it moot.
      prepare.set(p, { now, change, at, main: st && !at && st[1] ? { base: st[1], ours: st[2] || "" } : null });
      verdicts.set(p, null);
    }
    const queued = paths.filter((p) => verdicts.get(p) === null);
    queued.slice(JUDGE_MAX_PATHS).forEach((p) => verdicts.set(p, `not judged: the decision model is asked about ${JUDGE_MAX_PATHS} paths at most`));
    const out = `not judged: the check's ${maxMs / 60_000} minutes ran out`;
    // A judged path's hunks (kept.mjs hunksOf), each with the lines around it (kept.mjs hunkView) when the head's file is
    // over JUDGE_MAX_BYTES, else the file whole; a hunk whose own question (the hunk with the file, or with the lines
    // around it) is over JUDGE_PATH_MAX_BYTES carries `over` (why it is not judged); or why the path is decided without
    // the model.
    const ready = async (p) => {
      const { now, change } = prepare.get(p);
      const branchDiff = await diff(change.before, change.after, p, { extra: ["--diff-algorithm=myers"], max: readMaxBytes });
      if (branchDiff === null) return `not judged: the branch's diff of the file is over ${readMaxBytes} bytes`;
      const list = hunksOf(branchDiff);
      if (!list.length) {
        const [b, a, n] = [oid(change.before), oid(change.after), oid(now)];
        // Neither side: the other name of a rename conflict, checked on its own; nothing of the branch's here.
        if (!b && !a) return "";
        // An empty file the branch deletes.
        if (!a) return n ? "the branch's change deletes the file, and the head keeps it" : "";
        // The branch changes no line here: it adds an empty file, or only puts the file under this name (one side of a
        // rename), which the head must still have.
        if (!b || b === a) return n ? "" : "the branch's change puts the file here, and the head has no such file";
        // Two different blobs with no hunk: git reads one as binary.
        return "a binary file that is not the branch's version";
      }
      let file = null;
      if (oid(now)) {
        const r = await git(["cat-file", "blob", oid(now)], { maxBytes: readMaxBytes });
        if (r.code !== 0 && !r.truncated) throw new Error(`git cat-file exited ${r.code}`);
        if (r.truncated) return `not judged: the file is over ${readMaxBytes} bytes`;
        file = r.stdout;
      }
      // #740: a file the branch adds (one hunk from no line, `@@ -0,0 +1,N @@`) is decided on its lines, no model: not
      // kept when the head has no such file; kept when the default branch has none there either and the head's file holds
      // every line of it, each as many times (linesHeld); else judged like any file.
      if (list.length === 1 && !oid(change.before) && list[0].from === 0 && list[0].count === 0) {
        if (!oid(now)) return "the branch adds the file, and the head has no such file";
        const added = addedOf(list[0]);
        if (!(await entry(onto, p)) && linesHeld(added, added.join("\n"), file)) return "";
      }
      const limit = `${JUDGE_PATH_MAX_BYTES / 1024} KiB`;
      const hunks = list.map((h, i) => ({ at: i + 1, text: h.text, header: h.header, raw: h, over: "" }));
      if (Buffer.byteLength(file ?? "") <= JUDGE_MAX_BYTES) {
        for (const h of hunks) if (Buffer.byteLength(h.text) + Buffer.byteLength(file ?? "") > JUDGE_PATH_MAX_BYTES) h.over = `not judged: the hunk with the file is over ${limit}; ${DECLARE_GENERATED}`;
        return { file, hunks, text: file };
      }
      // Where the change's lines are in the head's file: from its base side, or (what the merge would still change) the
      // head's own lines.
      let moves = [];
      if (!change.merged) {
        const d = await diff(change.before, now, p, { extra: U0, max: readMaxBytes });
        if (d === null) return `not judged: the file is over ${readMaxBytes} bytes`;
        moves = hunksOf(d);
      }
      // Each hunk's view gets what its own question has left after the hunk.
      for (const h of hunks) {
        const room = JUDGE_PATH_MAX_BYTES - Buffer.byteLength(h.text);
        h.view = room > 0 ? hunkView({ file, hunk: h.raw, moves, max: room, context: JUDGE_VIEW_LINES, whole: false }) : null;
        if (!h.view) h.over = `not judged: the hunk with the lines around it is over ${limit}; ${DECLARE_GENERATED}`;
      }
      return { file: null, hunks, text: file };
    };
    let over = false;
    // Every question to the decision model, at most JUDGE_AT_ONCE at a time across all paths: `skip()` true, or the time
    // run out, when its turn comes leaves it unasked (`{skipped}`; null for the time).
    let active = 0;
    const waiting = [];
    const ask = async (it, skip = () => false) => {
      while (active >= JUDGE_AT_ONCE) await new Promise((go) => waiting.push(go));
      if (over || skip()) {
        waiting.shift()?.();
        return over ? null : { skipped: true };
      }
      active++;
      try {
        return await judge(it);
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
    // One path: all its hunks in one question when they fit JUDGE_PATH_MAX_BYTES with the file or their views, else in
    // groups packed in order up to it, asked at once; a group not kept asks each of its hunks alone, in order, up to the
    // first not kept, and no further group starts. Every hunk of a group kept alone keeps the group only when the group's
    // answer was unsure (kept under the floor, lost under it, no answer). null when the time ran out first.
    const judgePath = async (p) => {
      const got = await ready(p);
      if (typeof got === "string") return got;
      const { now, change, at: moved, main } = prepare.get(p);
      const { file, hunks, text } = got;
      const of = hunks.length;
      const item = (hs) => ({ path: moved ?? p, ...(moved ? { moved: p } : {}), ...(movedTo.size ? { renames: [...movedTo] } : {}), of, merged: !!change.merged, file: oid(now) ? file : null, hunks: hs.map(({ at, text, view }) => ({ at, text, view })) });
      const named = (h, why) => `hunk ${h.at} of ${of} (${h.header}): ${why}`;
      // #763: a hunk surely lost, or judged under the floor (#830), kept for the corrective pass with what it is named under.
      const lostHunk = (h, why) => {
        const said = named(h, why);
        sure.push({ p, h, said, of, file: text });
        return said;
      };
      // A hunk no question can hold is kept when it removes no line and the head's file holds each line it adds at least
      // as many times as the branch's file does (#740, linesHeld, exact lines, no model); any other such hunk leaves the
      // path not kept, each named, and the others are not asked.
      let after;
      const afterText = async () => {
        if (after === undefined) {
          const r = oid(change.after) ? await git(["cat-file", "blob", oid(change.after)], { maxBytes: readMaxBytes }) : { code: 1 };
          after = r.code === 0 && !r.truncated ? r.stdout : null;
        }
        return after;
      };
      // #830: a hunk whose change git's merge finds in the head's file already, at line grain or, in a prose file
      // (sentences.mjs isProse, on the linguist attributes the default branch gives the path), at sentence grain
      // (holdsChange: the branch's change of that hunk alone, from its base, merged into the file changes nothing), is
      // kept with no question: the branch's lines or sentences resolved as the branch left them, or the same edit made on
      // both sides. A hunk that removes lines also needs each of them gone from the head as from the branch's file
      // (kept.mjs hunkHeld): a line the default branch moved away from where the hunk removed it is still there, and
      // goes to the model, unless the default branch added that many copies of it (#1197). A hunk that only removes lines
      // is also kept when the head removes or replaces each of them at its place and the default branch changed none
      // (kept.mjs removedAtPlace, on the -U0 diffs from the base): a moved block's removal beside the default branch's
      // edits. Not for what merging the branch's change would still change (`merged`), whose base is the head's file.
      // #740: the default branch's change to the file, the branch's and the head's, each a -U0 diff from the base, read once.
      const u0 = new Map();
      const ranges = async (b, a) => {
        const k = `${oid(b)}..${oid(a)}`;
        if (!u0.has(k)) u0.set(k, hunksOf((await diff(b, a, p, { extra: U0, max: readMaxBytes })) ?? ""));
        return u0.get(k);
      };
      if (!change.merged && text !== null) {
        const read = async (e) => {
          const r = oid(e) ? await git(["cat-file", "blob", oid(e)], { maxBytes: readMaxBytes }) : { code: 0, stdout: "" };
          return r.code === 0 && !r.truncated ? r.stdout : null;
        };
        const before = await read(change.before);
        const a = before === null ? null : await afterText();
        const kinds = await git(["check-attr", `--source=${onto}`, "-z", ...PROSE_ATTRS, "--", moved ?? p]);
        const prose = kinds.code === 0 && isProse(moved ?? p, proseAttrs(kinds.stdout).get(moved ?? p));
        if (a !== null) {
          const ours = main ? await read(main.ours) : null;
          const [mine, toHead, onMain] = [await ranges(change.before, change.after), await ranges(change.before, now), main ? await ranges(main.base, main.ours) : []];
          for (const h of hunks) h.held = await hunkHeld({ head: text, before, after: a, hunk: h.raw, dir: scratch, prose, ours, mine, toHead, onMain });
        }
      }
      const unjudged = [];
      for (const h of hunks.filter((x) => x.over && !x.held)) {
        const a = removesAny(h.raw) ? null : await afterText();
        if (a === null || !linesHeld(addedOf(h.raw), a, text)) unjudged.push(h);
      }
      if (unjudged.length) return unjudged.map((h) => named(h, h.over)).join(", ");
      const open = hunks.filter((h) => !h.over && !h.held);
      if (!open.length) return "";
      // A hunk the model judged surely lost: when every change of it (the branch's -U0 hunks within its old lines)
      // removes or replaces lines and the default branch changed or removed every one of those lines too, asked whether
      // that made it moot; "" when it did, null when the time ran out first, else the hunk named with why.
      const settle = async (h, ans) => {
        // #830: a verdict under the floor goes back to the worker once, as a hunk surely lost does, before it can Block.
        if (!ans.lost) return ans.unsure ? lostHunk(h, ans.why) : named(h, ans.why);
        if (!main) return lostHunk(h, ans.why);
        const why = ans.why;
        const end = h.raw.from + h.raw.count - 1;
        const subs = (await ranges(change.before, change.after)).filter((m) => (m.count ? m.from >= h.raw.from && m.from + m.count - 1 <= end : m.from >= h.raw.from - 1 && m.from <= end));
        const lines = subs.flatMap((m) => Array.from({ length: m.count }, (_, i) => m.from + i));
        const moves = await ranges(main.base, main.ours);
        if (!subs.length || subs.some((m) => !m.count) || !allChanged(lines, moves)) return lostHunk(h, why);
        const touching = moves.filter((m) => m.count > 0 && lines.some((n) => n >= m.from && n < m.from + m.count));
        const commits = (await git(["rev-list", "--abbrev-commit", "--abbrev=7", `${old}..${onto}`, "--", `:(literal)${p}`])).stdout.split("\n").filter(Boolean);
        const by = `the default branch${commits.length ? ` (${listed(commits, 3)})` : ""} also changed or removed every line it changes`;
        const question = { ...item([h]), main: touching.map((m) => m.text).join("\n") };
        if (Buffer.byteLength(keptInput(question)) > JUDGE_PATH_MAX_BYTES) return lostHunk(h, `${why}; ${by}, too much with the file to ask whether that made it moot`);
        const a = await ask(question);
        if (!a) return null;
        if (!a.moot) return lostHunk(h, `${why}; ${by}, and the decision model did not judge it moot: ${a.why}`);
        mooted.push(`hunk ${h.at} of ${p}${commits.length ? ` (${listed(commits, 3)})` : ""}`);
        return "";
      };
      // The groups: the file whole counts once in each question, each view with its hunk.
      const base = Buffer.byteLength(file ?? "");
      const cost = (h) => Buffer.byteLength(h.text) + Buffer.byteLength(h.view?.file ?? "");
      const groups = [];
      let size = base;
      for (const h of open) {
        if (groups.length && size + cost(h) <= JUDGE_PATH_MAX_BYTES) groups.at(-1).push(h);
        else {
          groups.push([h]);
          size = base;
        }
        size += cost(h);
      }
      let failed = false;
      const stop = () => failed;
      // #763: the hunks decided alone, or kept with their group: the rest are asked alone once the path is named for a
      // hunk surely lost (sweeps), at most a hunk question and a moot question each.
      const alone = new Set();
      const judgeGroup = async (g) => {
        const all = await ask(item(g), stop);
        if (!all || all.skipped) return all ? undefined : null;
        if (all.kept) {
          g.forEach((h) => alone.add(h));
          return "";
        }
        if (g.length === 1) {
          alone.add(g[0]);
          return settle(g[0], all);
        }
        // Each hunk alone: to name the one not kept, and, after an unsure answer for the group, to decide. A sure `lost`
        // for the group stands even when every hunk alone reads kept; with a hunk moot (settle), the group without the
        // moot hunks is asked again, and a sure `lost` for that stands.
        const moot = new Set();
        for (const h of g) {
          const one = await ask(item([h]));
          if (!one) return null;
          alone.add(h);
          if (one.kept) continue;
          const r = await settle(h, one);
          if (r !== "") return r;
          moot.add(h);
        }
        if (!all.lost) return "";
        const rest = g.filter((h) => !moot.has(h));
        if (!rest.length) return "";
        const again = moot.size ? await ask(item(rest)) : all;
        if (!again) return null;
        const which = moot.size ? `hunks ${rest.map((h) => h.at).join(", ")}` : groups.length === 1 ? "the file" : `hunks ${g[0].at} to ${g.at(-1).at}`;
        return again.lost ? `${again.why} for ${which} as a whole, though no hunk asked alone was` : "";
      };
      const res = await Promise.all(
        groups.map(async (g) => {
          const r = await judgeGroup(g);
          if (r) failed = true;
          return r;
        }),
      );
      const why = res.find((r) => r) ?? (res.includes(null) ? null : "");
      if (why && sure.some((s) => s.p === p && s.said === why))
        sweeps.set(p, async () => {
          for (const h of open) {
            if (alone.has(h) || over) continue;
            alone.add(h);
            const one = await ask(item([h]));
            if (!one) return;
            if (one.lost || one.unsure) await settle(h, one);
          }
        });
      return why;
    };
    let timer;
    const deadline = new Promise((done) => (timer = setTimeout(done, maxMs)));
    const work = queued.slice(0, JUDGE_MAX_PATHS);
    let next = 0;
    const lane = async () => {
      while (!over && next < work.length) {
        const p = work[next++];
        const why = await judgePath(p);
        if (!over && why !== null) verdicts.set(p, why);
        // #763: the path is named already; its other hunks surely lost, or judged under the floor, are only for the
        // corrective pass.
        if (!over && why) await sweeps.get(p)?.();
      }
    };
    try {
      await Promise.race([
        Promise.all(Array.from({ length: JUDGE_AT_ONCE }, lane)),
        deadline.then(() => {
          over = true;
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    for (const p of queued.slice(0, JUDGE_MAX_PATHS)) if (verdicts.get(p) === null) verdicts.set(p, out);
    const lost = [];
    for (const p of paths) {
      const why = verdicts.get(p);
      if (!why) {
        if (prepare.get(p)?.at) movedKept.push(`${p} to ${movedTo.get(p)}`);
        continue;
      }
      const commits = (await git(["rev-list", "--abbrev-commit", "--abbrev=7", `${old}..${from}`, "--", `:(literal)${p}`])).stdout.split("\n").filter(Boolean);
      lost.push(`${p}${movedTo.has(p) ? `, moved to ${movedTo.get(p)},` : ""}${commits.length ? ` (${listed(commits, 3)})` : ""}: ${why}`);
    }
    if (lost.length) {
      // #763: every path named for a hunk surely lost or judged under the floor: those hunks, each with the head's lines
      // around it, for one corrective pass (worker.mjs sendBackGuard).
      const found = [...sure];
      const named = paths.filter((p) => verdicts.get(p));
      if (named.every((p) => found.some((s) => s.p === p && s.said === verdicts.get(p)))) {
        const each = named.flatMap((p) => found.filter((s, i) => s.p === p && found.findIndex((t) => t.p === p && t.h === s.h) === i).sort((a, b) => a.h.at - b.h.at));
        for (const { p, h, of, file } of each) {
          const { now, change, at } = prepare.get(p);
          const d = file === null || change.merged ? "" : await diff(change.before, now, p, { extra: U0, max: readMaxBytes });
          const view = file === null || d === null ? null : hunkView({ file, hunk: h.raw, moves: hunksOf(d), max: JUDGE_PATH_MAX_BYTES, context: JUDGE_VIEW_LINES, whole: false });
          box.rebaseLost.push({ path: at ?? p, at: h.at, of, header: h.header, text: h.text, merged: !!change.merged, view });
        }
      }
      return `the branch it left drops the Objective's change to ${lost.length} path(s): ${lost.join("; ")}`;
    }
    if (movedKept.length) box.rebaseNote = [box.rebaseNote, `the conflict pass renamed the branch's ${movedKept.join(", ")}, which keeps its change`].filter(Boolean).join("; ");
    if (mooted.length) box.rebaseNote = [box.rebaseNote, `the default branch rewrote or removed every line of the branch's ${mooted.join(", ")}, which the decision model judged moot`].filter(Boolean).join("; ");
    return "";
  };

  /**
   * #1206: after the conflict pass, whether the merge `head` Pendulum built from the conflicted files keeps both sides'
   * change to each of them (keptOn, the branch's and then the default branch's), or "" when it does or there is no
   * `judge` (no decider: the exact checks of box.result are the whole check). Paths outside the conflict are git's merge
   * and never asked about. `box.rebaseLost` (#763): the hunks surely lost or judged under the floor, each with its
   * `side`, when every path named is named for one, for the corrective pass (update.mjs updateGuard); `box.rebaseNote`
   * the hunks judged moot.
   */
  box.kept = async ({ draft, head, judge = null, maxMs = JUDGE_MAX_MS }) => {
    box.rebaseLost = [];
    box.rebaseNote = "";
    if (!judge || !draft.conflicts.length) return "";
    const base = await git(["merge-base", draft.from, draft.onto]);
    const old = base.code === 0 ? String(base.stdout).trim() : "";
    const sides = [
      { side: "branch", from: draft.from, onto: draft.onto, order: [1, 3, 2] },
      { side: "main", from: draft.onto, onto: draft.from, order: [1, 2, 3] },
    ];
    const results = [];
    for (const { side, from, onto, order } of sides) {
      const stages = new Map(draft.conflicts.map((p) => {
        const st = draft.stages.get(p) ?? {};
        return [p, { 1: st[order[0]] || "", 2: st[order[1]] || "", 3: st[order[2]] || "" }];
      }));
      try {
        results.push(await keptOn({ paths: draft.conflicts, old: old || draft.onto, head, onto, stages, from, side, attrs: draft.onto, judge, maxMs }));
      } catch (e) {
        log(`rebase check: ${String(e?.message || e).slice(0, 200)}`);
        return "Pendulum could not compare the merge with the two sides of the conflict";
      }
    }
    const failed = results.filter((r) => r.why);
    box.rebaseNote = results.map((r) => r.note).filter(Boolean).join("; ");
    if (failed.every((r) => r.lost.length)) box.rebaseLost = failed.flatMap((r) => r.lost);
    return failed.map((r) => r.why).join("; ");
  };

  /**
   * #1206: one side's change to each conflicted path of a merge, kept in the result `head` or not, decided on the
   * conflict's own three versions: `stages` maps each path to {1: the base, 2: the other side, 3: this side} entries
   * (`<mode> <blob>`), `from` this side's tip and `onto` the other's (for the commits named), `side` "branch" or "main",
   * `attrs` the commit whose attributes say which paths are prose. Kept when the result has exactly this side's entry;
   * exactly not, on another file mode or a binary, Git LFS, symlink or submodule entry that is not this side's; a file this
   * side adds that the result does not have. Else this side's hunks from the base: a hunk whose change git's merge finds
   * in the result already (kept.mjs hunkHeld, at sentence grain in a prose file, #830; a moved block, #1197) is kept with
   * no question; the rest go to `judge` (kept.mjs), as keptLeft asks them, with the moot question (#740) where the other
   * side changed every line a hunk surely lost changes. {why, lost, note}: `why` names each path not kept, "" when every
   * one is; `lost` (#763) every hunk judged surely lost or under the floor when each path named is named for one, each
   * {path, side, at, of, header, text, view}, else []; `note` the hunks the model judged moot, for the progress comment.
   */
  const keptOn = async ({ paths, old, head, onto, stages, from, side, attrs, judge, maxMs = JUDGE_MAX_MS }) => {
    const whose = side === "main" ? "the default branch's" : "the branch's";
    const who = side === "main" ? "the default branch" : "the branch";
    const other = side === "main" ? "the branch" : "the default branch";
    const empty = await git(["hash-object", "-t", "blob", "-w", "--stdin"], { input: "" });
    if (empty.code !== 0) throw new Error(`git hash-object exited ${empty.code}`);
    const none = empty.stdout.trim();
    const entry = treeEntry;
    const oid = (e) => (e ? e.split(" ")[1] : "");
    const mode = (e) => (e ? e.split(" ")[0] : "");
    // Anything but a regular file (a submodule's commit, a symlink): decided on its mode and object id alone.
    const plain = (e) => !e || mode(e) === "100644" || mode(e) === "100755";
    // A blob git reads as binary (a NUL in its first 8000 bytes, git's own test) or a Git LFS pointer.
    const binary = async (e) => {
      if (!e) return false;
      const r = await git(["cat-file", "blob", oid(e)], { encoding: "buffer", maxBytes: 8000 });
      const b = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(String(r.stdout || ""));
      return b.includes(0) || !!parsePointer(b.toString("utf8"));
    };
    // git's diff of two blobs, its headers naming path `p` where git names the blob ids.
    const diff = async (a, b, p, { extra = [], max = JUDGE_MAX_BYTES } = {}) => {
      const ids = [oid(a) || none, oid(b) || none];
      const r = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...extra, ...ids], { maxBytes: max });
      if (r.code !== 0 && !r.truncated) throw new Error(`git diff exited ${r.code}`);
      if (r.truncated) return null;
      const head = (l) => /^(diff --git |--- |\+\+\+ )/.test(l);
      return r.stdout
        .split("\n")
        .map((l) => (head(l) ? ids.reduce((x, id) => x.replaceAll(id, () => p), l) : l))
        .join("\n");
    };
    // Each path decided exactly where it can be; the rest queued for the decision model.
    const verdicts = new Map();
    const prepare = new Map();
    // #740: a hunk the default branch made moot (judgePath settle): said on the progress comment too.
    const mooted = [];
    // #763: each hunk judged surely lost and not moot, or under the floor (#830), with the path's reason it was named under
    // (judgePath settle); and for a path named for one, the rest of its hunks asked alone, so the corrective pass is told
    // every one.
    const sure = [];
    const sweeps = new Map();
    for (const p of paths) {
      const st = stages.get(p);
      const theirs = st[3] || "";
      const now = await entry(head, p);
      if (now === theirs) continue;
      const exact = await (async () => {
        // The file mode, apart from the content: the mode this side's change sets, against the result's.
        const meant = mode(st[3]) !== mode(st[1]) ? mode(st[3]) : "";
        if (now && meant && mode(now) !== meant) return `its file mode is ${mode(now)}, ${whose} change makes it ${meant}`;
        if (oid(now) && oid(now) === oid(theirs)) return "";
        if (![theirs, now, st[2] || "", st[1] || ""].every(plain)) return `a submodule or symlink that is not ${whose} version`;
        if ((await binary(theirs)) || (await binary(now)) || (await binary(st[2] || "")) || (await binary(st[1] || ""))) return `a binary or Git LFS file that is not ${whose} version`;
        return null;
      })();
      if (exact !== null) {
        if (exact) verdicts.set(p, exact);
        continue;
      }
      // This side's change to the path, from the base both sides started from; for a file the base had, the base and the
      // other side's change, so a hunk not kept whose every changed line the other side changed too can be asked whether
      // that made it moot (#740).
      prepare.set(p, { now, change: { before: st[1] || "", after: theirs }, main: st[1] ? { base: st[1], ours: st[2] || "" } : null });
      verdicts.set(p, null);
    }
    const queued = paths.filter((p) => verdicts.get(p) === null);
    queued.slice(JUDGE_MAX_PATHS).forEach((p) => verdicts.set(p, `not judged: the decision model is asked about ${JUDGE_MAX_PATHS} paths at most`));
    const out = `not judged: the check's ${maxMs / 60_000} minutes ran out`;
    // A judged path's hunks (kept.mjs hunksOf), each with the lines around it (kept.mjs hunkView) when the head's file is
    // over JUDGE_MAX_BYTES, else the file whole; a hunk whose own question (the hunk with the file, or with the lines
    // around it) is over JUDGE_PATH_MAX_BYTES carries `over` (why it is not judged); or why the path is decided without
    // the model.
    const ready = async (p) => {
      const { now, change } = prepare.get(p);
      const sideDiff = await diff(change.before, change.after, p, { extra: ["--diff-algorithm=myers"], max: readMaxBytes });
      if (sideDiff === null) return `not judged: ${whose} diff of the file is over ${readMaxBytes} bytes`;
      const list = hunksOf(sideDiff);
      if (!list.length) {
        const [b, a, n] = [oid(change.before), oid(change.after), oid(now)];
        if (!b && !a) return "";
        // An empty file this side deletes.
        if (!a) return n ? `${whose} change deletes the file, and the result keeps it` : "";
        // This side changes no line here: it adds an empty file, which the result must still have.
        if (!b || b === a) return n ? "" : `${whose} change adds the file, and the result has no such file`;
        // Two different blobs with no hunk: git reads one as binary.
        return `a binary file that is not ${whose} version`;
      }
      let file = null;
      if (oid(now)) {
        const r = await git(["cat-file", "blob", oid(now)], { maxBytes: readMaxBytes });
        if (r.code !== 0 && !r.truncated) throw new Error(`git cat-file exited ${r.code}`);
        if (r.truncated) return `not judged: the file is over ${readMaxBytes} bytes`;
        file = r.stdout;
      }
      // #740: a file this side adds (one hunk from no line, `@@ -0,0 +1,N @@`) is decided on its lines, no model: not
      // kept when the result has no such file; else judged like any file (the other side added one too: an add/add conflict).
      if (list.length === 1 && !oid(change.before) && list[0].from === 0 && list[0].count === 0 && !oid(now)) return `${who} adds the file, and the result has no such file`;
      const limit = `${JUDGE_PATH_MAX_BYTES / 1024} KiB`;
      const hunks = list.map((h, i) => ({ at: i + 1, text: h.text, header: h.header, raw: h, over: "" }));
      if (Buffer.byteLength(file ?? "") <= JUDGE_MAX_BYTES) {
        for (const h of hunks) if (Buffer.byteLength(h.text) + Buffer.byteLength(file ?? "") > JUDGE_PATH_MAX_BYTES) h.over = `not judged: the hunk with the file is over ${limit}; ${DECLARE_GENERATED}`;
        return { file, hunks, text: file };
      }
      // Where the change's lines are in the result's file, from its base side.
      const d = await diff(change.before, now, p, { extra: U0, max: readMaxBytes });
      if (d === null) return `not judged: the file is over ${readMaxBytes} bytes`;
      const moves = hunksOf(d);
      // Each hunk's view gets what its own question has left after the hunk.
      for (const h of hunks) {
        const room = JUDGE_PATH_MAX_BYTES - Buffer.byteLength(h.text);
        h.view = room > 0 ? hunkView({ file, hunk: h.raw, moves, max: room, context: JUDGE_VIEW_LINES, whole: false }) : null;
        if (!h.view) h.over = `not judged: the hunk with the lines around it is over ${limit}; ${DECLARE_GENERATED}`;
      }
      return { file: null, hunks, text: file };
    };
    let over = false;
    // Every question to the decision model, at most JUDGE_AT_ONCE at a time across all paths: `skip()` true, or the time
    // run out, when its turn comes leaves it unasked (`{skipped}`; null for the time).
    let active = 0;
    const waiting = [];
    const ask = async (it, skip = () => false) => {
      while (active >= JUDGE_AT_ONCE) await new Promise((go) => waiting.push(go));
      if (over || skip()) {
        waiting.shift()?.();
        return over ? null : { skipped: true };
      }
      active++;
      try {
        return await judge(it);
      } finally {
        active--;
        waiting.shift()?.();
      }
    };
    // One path: all its hunks in one question when they fit JUDGE_PATH_MAX_BYTES with the file or their views, else in
    // groups packed in order up to it, asked at once; a group not kept asks each of its hunks alone, in order, up to the
    // first not kept, and no further group starts. Every hunk of a group kept alone keeps the group only when the group's
    // answer was unsure (kept under the floor, lost under it, no answer). null when the time ran out first.
    const judgePath = async (p) => {
      const got = await ready(p);
      if (typeof got === "string") return got;
      const { now, change, main } = prepare.get(p);
      const { file, hunks, text } = got;
      const of = hunks.length;
      const item = (hs) => ({ path: p, side, of, file: oid(now) ? file : null, hunks: hs.map(({ at, text, view }) => ({ at, text, view })) });
      const named = (h, why) => `hunk ${h.at} of ${of} (${h.header}): ${why}`;
      // #763: a hunk surely lost, or judged under the floor (#830), kept for the corrective pass with what it is named under.
      const lostHunk = (h, why) => {
        const said = named(h, why);
        sure.push({ p, h, said, of, file: text });
        return said;
      };
      // A hunk no question can hold is kept when it removes no line and the head's file holds each line it adds at least
      // as many times as the branch's file does (#740, linesHeld, exact lines, no model); any other such hunk leaves the
      // path not kept, each named, and the others are not asked.
      let after;
      const afterText = async () => {
        if (after === undefined) {
          const r = oid(change.after) ? await git(["cat-file", "blob", oid(change.after)], { maxBytes: readMaxBytes }) : { code: 1 };
          after = r.code === 0 && !r.truncated ? r.stdout : null;
        }
        return after;
      };
      // #830: a hunk whose change git's merge finds in the head's file already, at line grain or, in a prose file
      // (sentences.mjs isProse, on the linguist attributes the default branch gives the path), at sentence grain
      // (holdsChange: the branch's change of that hunk alone, from its base, merged into the file changes nothing), is
      // kept with no question: the branch's lines or sentences resolved as the branch left them, or the same edit made on
      // both sides. A hunk that removes lines also needs each of them gone from the head as from the branch's file
      // (kept.mjs hunkHeld): a line the default branch moved away from where the hunk removed it is still there, and
      // goes to the model, unless the default branch added that many copies of it (#1197). A hunk that only removes lines
      // is also kept when the head removes or replaces each of them at its place and the default branch changed none
      // (kept.mjs removedAtPlace, on the -U0 diffs from the base): a moved block's removal beside the default branch's
      // edits. Not for what merging the branch's change would still change (`merged`), whose base is the head's file.
      // #740: the default branch's change to the file, the branch's and the head's, each a -U0 diff from the base, read once.
      const u0 = new Map();
      const ranges = async (b, a) => {
        const k = `${oid(b)}..${oid(a)}`;
        if (!u0.has(k)) u0.set(k, hunksOf((await diff(b, a, p, { extra: U0, max: readMaxBytes })) ?? ""));
        return u0.get(k);
      };
      if (text !== null) {
        const read = async (e) => {
          const r = oid(e) ? await git(["cat-file", "blob", oid(e)], { maxBytes: readMaxBytes }) : { code: 0, stdout: "" };
          return r.code === 0 && !r.truncated ? r.stdout : null;
        };
        const before = await read(change.before);
        const a = before === null ? null : await afterText();
        const kinds = await git(["check-attr", `--source=${attrs}`, "-z", ...PROSE_ATTRS, "--", p]);
        const prose = kinds.code === 0 && isProse(p, proseAttrs(kinds.stdout).get(p));
        if (a !== null) {
          const ours = main ? await read(main.ours) : null;
          const [mine, toHead, onMain] = [await ranges(change.before, change.after), await ranges(change.before, now), main ? await ranges(main.base, main.ours) : []];
          for (const h of hunks) h.held = await hunkHeld({ head: text, before, after: a, hunk: h.raw, dir: scratch, prose, ours, mine, toHead, onMain });
          // #1206: a hunk of the default branch's change is also held when the branch changed every line it changes (the
          // Objective's version of those lines stands), or when the result holds every line it adds and none it removes
          // more often than the default branch's file does (kept.mjs linesHeld, linesGone: exact lines).
          if (side === "main") for (const h of hunks) h.held ||= sameLines(h.raw, mine, onMain) || ((!addedOf(h.raw).some((l) => l.trim()) || linesHeld(addedOf(h.raw), a, text)) && linesGone(removedOf(h.raw), a, text));
        }
      }
      const unjudged = [];
      for (const h of hunks.filter((x) => x.over && !x.held)) {
        const a = removesAny(h.raw) ? null : await afterText();
        if (a === null || !linesHeld(addedOf(h.raw), a, text)) unjudged.push(h);
      }
      if (unjudged.length) return unjudged.map((h) => named(h, h.over)).join(", ");
      const open = hunks.filter((h) => !h.over && !h.held);
      if (!open.length) return "";
      // A hunk the model judged surely lost: when every change of it (the branch's -U0 hunks within its old lines)
      // removes or replaces lines and the default branch changed or removed every one of those lines too, asked whether
      // that made it moot; "" when it did, null when the time ran out first, else the hunk named with why.
      const settle = async (h, ans) => {
        // #830: a verdict under the floor goes back to the worker once, as a hunk surely lost does, before it can Block.
        if (!ans.lost) return ans.unsure ? lostHunk(h, ans.why) : named(h, ans.why);
        if (!main) return lostHunk(h, ans.why);
        const why = ans.why;
        const end = h.raw.from + h.raw.count - 1;
        const subs = (await ranges(change.before, change.after)).filter((m) => (m.count ? m.from >= h.raw.from && m.from + m.count - 1 <= end : m.from >= h.raw.from - 1 && m.from <= end));
        const lines = subs.flatMap((m) => Array.from({ length: m.count }, (_, i) => m.from + i));
        const moves = await ranges(main.base, main.ours);
        if (!subs.length || subs.some((m) => !m.count) || !allChanged(lines, moves)) return lostHunk(h, why);
        const touching = moves.filter((m) => m.count > 0 && lines.some((n) => n >= m.from && n < m.from + m.count));
        const commits = (await git(["rev-list", "--abbrev-commit", "--abbrev=7", `${old}..${onto}`, "--", `:(literal)${p}`])).stdout.split("\n").filter(Boolean);
        const by = `${other}${commits.length ? ` (${listed(commits, 3)})` : ""} also changed or removed every line it changes`;
        const question = { ...item([h]), main: touching.map((m) => m.text).join("\n") };
        if (Buffer.byteLength(keptInput(question)) > JUDGE_PATH_MAX_BYTES) return lostHunk(h, `${why}; ${by}, too much with the file to ask whether that made it moot`);
        const a = await ask(question);
        if (!a) return null;
        if (!a.moot) return lostHunk(h, `${why}; ${by}, and the decision model did not judge it moot: ${a.why}`);
        mooted.push(`hunk ${h.at} of ${p}${commits.length ? ` (${listed(commits, 3)})` : ""}`);
        return "";
      };
      // The groups: the file whole counts once in each question, each view with its hunk.
      const base = Buffer.byteLength(file ?? "");
      const cost = (h) => Buffer.byteLength(h.text) + Buffer.byteLength(h.view?.file ?? "");
      const groups = [];
      let size = base;
      for (const h of open) {
        if (groups.length && size + cost(h) <= JUDGE_PATH_MAX_BYTES) groups.at(-1).push(h);
        else {
          groups.push([h]);
          size = base;
        }
        size += cost(h);
      }
      let failed = false;
      const stop = () => failed;
      // #763: the hunks decided alone, or kept with their group: the rest are asked alone once the path is named for a
      // hunk surely lost (sweeps), at most a hunk question and a moot question each.
      const alone = new Set();
      const judgeGroup = async (g) => {
        const all = await ask(item(g), stop);
        if (!all || all.skipped) return all ? undefined : null;
        if (all.kept) {
          g.forEach((h) => alone.add(h));
          return "";
        }
        if (g.length === 1) {
          alone.add(g[0]);
          return settle(g[0], all);
        }
        // Each hunk alone: to name the one not kept, and, after an unsure answer for the group, to decide. A sure `lost`
        // for the group stands even when every hunk alone reads kept; with a hunk moot (settle), the group without the
        // moot hunks is asked again, and a sure `lost` for that stands.
        const moot = new Set();
        for (const h of g) {
          const one = await ask(item([h]));
          if (!one) return null;
          alone.add(h);
          if (one.kept) continue;
          const r = await settle(h, one);
          if (r !== "") return r;
          moot.add(h);
        }
        if (!all.lost) return "";
        const rest = g.filter((h) => !moot.has(h));
        if (!rest.length) return "";
        const again = moot.size ? await ask(item(rest)) : all;
        if (!again) return null;
        const which = moot.size ? `hunks ${rest.map((h) => h.at).join(", ")}` : groups.length === 1 ? "the file" : `hunks ${g[0].at} to ${g.at(-1).at}`;
        return again.lost ? `${again.why} for ${which} as a whole, though no hunk asked alone was` : "";
      };
      const res = await Promise.all(
        groups.map(async (g) => {
          const r = await judgeGroup(g);
          if (r) failed = true;
          return r;
        }),
      );
      const why = res.find((r) => r) ?? (res.includes(null) ? null : "");
      if (why && sure.some((s) => s.p === p && s.said === why))
        sweeps.set(p, async () => {
          for (const h of open) {
            if (alone.has(h) || over) continue;
            alone.add(h);
            const one = await ask(item([h]));
            if (!one) return;
            if (one.lost || one.unsure) await settle(h, one);
          }
        });
      return why;
    };
    let timer;
    const deadline = new Promise((done) => (timer = setTimeout(done, maxMs)));
    const work = queued.slice(0, JUDGE_MAX_PATHS);
    let next = 0;
    const lane = async () => {
      while (!over && next < work.length) {
        const p = work[next++];
        const why = await judgePath(p);
        if (!over && why !== null) verdicts.set(p, why);
        // #763: the path is named already; its other hunks surely lost, or judged under the floor, are only for the
        // corrective pass.
        if (!over && why) await sweeps.get(p)?.();
      }
    };
    try {
      await Promise.race([
        Promise.all(Array.from({ length: JUDGE_AT_ONCE }, lane)),
        deadline.then(() => {
          over = true;
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    for (const p of queued.slice(0, JUDGE_MAX_PATHS)) if (verdicts.get(p) === null) verdicts.set(p, out);
    const lost = [];
    for (const p of paths) {
      const why = verdicts.get(p);
      if (!why) continue;
      const commits = (await git(["rev-list", "--abbrev-commit", "--abbrev=7", `${old}..${from}`, "--", `:(literal)${p}`])).stdout.split("\n").filter(Boolean);
      lost.push(`${p}${commits.length ? ` (${listed(commits, 3)})` : ""}: ${why}`);
    }
    const hunksLost = [];
    if (lost.length) {
      // #763: every path named for a hunk surely lost or judged under the floor: those hunks, each with the head's lines
      // around it, for one corrective pass (worker.mjs sendBackGuard).
      const found = [...sure];
      const named = paths.filter((p) => verdicts.get(p));
      if (named.every((p) => found.some((s) => s.p === p && s.said === verdicts.get(p)))) {
        const each = named.flatMap((p) => found.filter((s, i) => s.p === p && found.findIndex((t) => t.p === p && t.h === s.h) === i).sort((a, b) => a.h.at - b.h.at));
        for (const { p, h, of, file } of each) {
          const { now, change } = prepare.get(p);
          const d = file === null ? "" : await diff(change.before, now, p, { extra: U0, max: readMaxBytes });
          const view = file === null || d === null ? null : hunkView({ file, hunk: h.raw, moves: hunksOf(d), max: JUDGE_PATH_MAX_BYTES, context: JUDGE_VIEW_LINES, whole: false });
          hunksLost.push({ path: p, side, at: h.at, of, header: h.header, text: h.text, view });
        }
      }
      return { why: `the result drops ${side === "main" ? "the default branch's" : "the Objective's"} change to ${lost.length} path(s): ${lost.join("; ")}`, lost: hunksLost, note: "" };
    }
    return { why: "", lost: [], note: mooted.length ? `${other} rewrote or removed every line of ${whose} ${mooted.join(", ")}, which the decision model judged moot` : "" };
  };

  /**
   * #673: where the conflict pass moved a file the branch adds past a name the default branch added (a numbered migration
   * renumbered): a Map of each such path to its new name. Looked for only where the head lacks the path or holds the
   * default branch's file there, and only among the names the head adds (against `onto`) that the branch's change does
   * not have (absent from `replayed`), paired by git's rename detection between the branch's version of those paths and
   * the head's files at those names, and nothing else; a regular file each.
   */
  const renamedIn = async ({ paths, old, head, onto, replayed, stages, entry }) => {
    const regular = (e) => ["100644", "100755"].includes(e.split(" ")[0]);
    const from = [];
    for (const p of paths) {
      const st = stages.get(p);
      const theirs = st ? st[3] || "" : await entry(replayed.tree, p);
      if (!theirs || !regular(theirs) || (await entry(old, p))) continue;
      const now = await entry(head, p);
      if (now === theirs || (now && now !== (await entry(onto, p)))) continue;
      from.push([p, theirs]);
    }
    if (!from.length) return new Map();
    const added = async (a) => {
      const r = await git(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", a, head]);
      if (r.code !== 0) throw new Error(`git diff exited ${r.code}`);
      return r.stdout.split("\0").filter(Boolean);
    };
    const notBranch = new Set(await added(replayed.tree));
    const to = [];
    for (const q of await added(onto)) {
      if (!notBranch.has(q) || paths.includes(q)) continue;
      const e = await entry(head, q);
      if (e && regular(e)) to.push([q, e]);
    }
    if (!to.length) return new Map();
    // Each side as a tree of its own, written from a scratch index.
    const tree = async (rows) => {
      const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, `moved-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`) };
      try {
        const u = await git(["update-index", "--add", "-z", "--index-info"], { env, input: rows.map(([p, e]) => `${e.split(" ")[0]} ${e.split(" ")[1]}\t${p}\0`).join("") });
        if (u.code !== 0) throw new Error(`git update-index exited ${u.code}`);
        const w = await git(["write-tree"], { env });
        if (w.code !== 0 || !SHA.test(w.stdout.trim())) throw new Error(`git write-tree exited ${w.code}`);
        return w.stdout.trim();
      } finally {
        rmSync(env.GIT_INDEX_FILE, { force: true });
      }
    };
    const r = await git(["diff", "-M", "--name-status", "--diff-filter=R", "--no-ext-diff", "--no-textconv", "-z", await tree(from), await tree(to)]);
    if (r.code !== 0) throw new Error(`git diff exited ${r.code}`);
    const f = r.stdout.split("\0");
    const moved = new Map();
    for (let i = 0; i + 2 < f.length; i += 3) if (/^R\d*$/.test(f[i])) moved.set(f[i + 1], f[i + 2]);
    return moved;
  };

  /**
   * The check with no decider: each of the branch's commits matched in the head by its author, author time and subject (only
   * a commit that changes something counts). One missing (a `rebase --skip`) is lost unless its patch is already in the
   * head (it reverse-applies there), as git rebase drops a commit whose change the base already has.
   */
  const commitsLeft = async ({ from, onto, head }) => {
    const old = (await git(["merge-base", from, onto])).stdout.trim();
    const commits = async (range) => {
      const r = await git(["log", "--no-merges", "-z", "--format=%H%x01%ae%x01%at%x01%s", range]);
      if (r.code !== 0) throw new Error(`git log exited ${r.code}`);
      return r.stdout.split("\0").filter(Boolean).map((l) => {
        const [id, ...key] = l.replace(/^\n/, "").split("\x01");
        return { id, key: key.join("\x01") };
      });
    };
    // Whether commit `id` changes nothing (`git diff-tree --quiet` against its parent exits 0).
    const empty = async (id) => (await git(["diff-tree", "--quiet", id])).code === 0;
    // Whether the head already has commit `id`'s patch: it reverse-applies to the head's tree, in a scratch index.
    const inHead = async (id) => {
      const patch = await git(["diff", "--binary", "--no-ext-diff", "--no-textconv", `${id}^`, id]);
      if (patch.code !== 0) throw new Error(`git diff exited ${patch.code}`);
      const env = { ...gitEnv(), GIT_INDEX_FILE: join(scratch, `onto-${process.pid}-${Date.now()}.index`) };
      try {
        if ((await git(["read-tree", head], { env })).code !== 0) throw new Error("git read-tree failed");
        return (await git(["apply", "--cached", "--check", "-R", "-"], { env, input: patch.stdout })).code === 0;
      } finally {
        rmSync(env.GIT_INDEX_FILE, { force: true });
      }
    };
    try {
      if (!SHA.test(old)) throw new Error("no merge base");
      // A commit that changes nothing keeps no work, whatever its author, time and subject: it is no counterpart.
      const kept = new Map();
      for (const c of await commits(`${onto}..${head}`)) if (!(await empty(c.id))) kept.set(c.key, (kept.get(c.key) || 0) + 1);
      const lost = [];
      for (const c of (await commits(`${old}..${from}`)).reverse()) {
        if (await empty(c.id)) continue;
        if (kept.get(c.key)) {
          kept.set(c.key, kept.get(c.key) - 1);
          continue;
        }
        // Dropped by git as already upstream only when its patch is already in the head.
        if (await inHead(c.id)) continue;
        lost.push(c.id);
      }
      if (lost.length) return `the branch it left drops ${lost.length} of the Objective's commit(s) (${lost.map((id) => id.slice(0, 7)).join(", ")}); with a ${GATEWAY.label} key Pendulum decides this on content`;
    } catch (e) {
      log(`rebase check: ${String(e?.message || e).slice(0, 200)}`);
      return "Pendulum could not compare the rebased branch with the branch before it";
    }
    return "";
  };

  /**
   * Local mode: keep `sha` (the merge a conflict pass's check stopped, box.result) on the branch
   * `<branch>-conflict-pass` of the agent's checkout, the Objective's local clone, which a Blocked Objective keeps and the
   * next stage's putOn leaves alone, so the pass's work is not lost; with none, an earlier one kept there is deleted: the
   * branch is only ever the last stopped pass's. Written as the agent, in its sandbox, with no hooks. {name, sha, branch};
   * {name, failed: true} when git could not write it (the log says why); {name, removed: true} when this pass left nothing
   * to keep and an earlier one kept there was deleted; null elsewhere (an Actions runner keeps nothing) or with nothing to
   * keep.
   */
  box.setAside = async (sha = "") => {
    if (!local) return null;
    const name = `${branch}-conflict-pass`;
    if (!sha) return (await dropAside()) ? { name, removed: true } : null;
    const r = await box.agentGit(["-c", "core.hooksPath=/dev/null", "branch", "-f", name, sha]);
    if (r.code !== 0) {
      log(`the conflict pass's head could not be kept on ${name}: ${gitError(r.stderr) || `exit ${r.code}`}`);
      return { name, failed: true };
    }
    return { name, sha, branch };
  };
  // The branch setAside keeps, deleted once (a later push of this stage, or a stop with nothing to keep): best effort.
  let asideDropped = false;
  // Whether there was one to delete.
  const dropAside = async () => {
    if (!local || asideDropped) return false;
    asideDropped = true;
    const r = await box.agentGit(["-c", "core.hooksPath=/dev/null", "branch", "-q", "-D", `${branch}-conflict-pass`]).catch(() => null);
    return r?.code === 0;
  };

  /** Refuse every later push with `reason` (fixed text): the caller found the branch must not go out as it stands. `cause`: its Block's when not the work's (`errorCause`). */
  box.block = (reason, { cause = null } = {}) => refuse(reason, { cause });

  /**
   * #1182: whether the Objective's branch holds a merge commit the default branch does not (a person's or GitHub's merge
   * of the default branch, resolving its conflicts): it is then brought up to date by merging the default branch, never by
   * a rebase, which would replay its commits past that merge and meet the conflicts it resolved again.
   */
  box.holdsMerge = async () => !!expected && Number(await must(["rev-list", "--merges", "--count", `refs/remotes/origin/${defaultBranch}..${expected}`])) > 0;

  /**
   * Bring the Objective's branch up to date with the default branch by a rebase onto it in a worktree of the mirror, with
   * Pendulum's identity and no hooks. Returns the new commit, or null when the rebase conflicts (it is aborted, and the
   * update is a merge: box.update).
   */
  box.rebase = async ({ name, email }) => {
    const dir = join(scratch, `rebase-${Date.now()}`);
    await must(["worktree", "add", "-q", "--detach", dir, expected]);
    const wt = (args, opts = {}) => exec("git", ["-C", dir, "-c", `user.name=${name}`, "-c", `user.email=${email}`, ...args], { env: gitEnv(), ...opts });
    const r = await wt(["rebase", "-q", "--no-autostash", `refs/remotes/origin/${defaultBranch}`]);
    const sha = r.code === 0 ? (await wt(["rev-parse", "HEAD"])).stdout.trim() : null;
    if (r.code !== 0) await wt(["rebase", "--abort"]);
    await git(["worktree", "remove", "--force", dir]);
    return sha;
  };

  /**
   * #1206: bring the Objective's branch (as GitHub has it) up to date with the default branch as fetched, Pendulum's
   * every git step: a clean rebase (box.rebase) unless the branch holds a merge commit (holdsMerge), else its merge
   * (box.draft). {sha, how: "rebase" | "merge", draft} when no conflict is left for a pass (`draft` the merge's, null for a
   * rebase); {sha: null, draft} when the merge leaves conflicts, a hand-over or a person's.
   */
  box.update = async (who) => {
    if (!(await box.holdsMerge())) {
      const sha = await box.rebase(who);
      if (sha) return { sha, how: "rebase", draft: null };
    }
    const draft = await box.draft({ from: expected, onto: base });
    return draft.conflicts.length || draft.handover.length || draft.person.length ? { sha: null, draft } : { sha: draft.sha, how: "merge", draft };
  };

  /**
   * #1206: Pendulum's merge of `onto` (the default branch's head) into `from` (the branch's head), computed in its mirror
   * by git merge-tree: no worktree, no hooks, nothing in progress anywhere. Each conflicted path is decided on git's
   * stages: one `onto` declares generated (GENERATED_ATTR) takes `onto`'s side (none: removed), and the regeneration check
   * runs on it (`generated`); one that merges clean by structure (fineMerge) takes that merge (`settled`); a regular text
   * file whose merged blob holds Pendulum's own marker lines (`<<<<<<< <from>`, `>>>>>>> <onto>`: git's, labelled with the
   * two commit ids) is left for the conflict pass (`conflicts`), as is a text file one side deleted and the other changed,
   * written with those marker lines around the side that kept it. A protected or read-only path (local.mjs
   * conflictHandover) is a hand-over (`handover`); any other (binary, a Git LFS pointer, a symlink or submodule, a
   * conflict git writes without markers) is a person's (`person`, each {path, why}). With neither, the merged tree is
   * committed with parents `from` and `onto` (`sha`, with Pendulum's identity, `box.author`): the result when
   * `conflicts` is empty, else the draft the conflict pass's checkout is put on. {from, onto, sha, conflicts, stages
   * (path to {1, 2, 3} entries, `<mode> <blob>`), settled, generated, handover, person}; rejects when git fails.
   */
  box.draft = async ({ from, onto }) => {
    const r = await git(["-c", "merge.conflictStyle=merge", "merge-tree", "--write-tree", "--no-messages", "-z", from, onto]);
    const [tree, ...entries] = String(r.stdout ?? "").split("\0");
    if ((r.code !== 0 && r.code !== 1) || !tree) throw new Error(`git merge-tree exited ${r.code}`);
    // Each entry, until the empty one that ends them: `<mode> <oid> <stage>` TAB `<path>`.
    const stages = new Map();
    for (const e of entries.slice(0, Math.max(0, entries.indexOf("")))) {
      const tab = e.indexOf("\t");
      const [mode, oid, stage] = e.slice(0, tab).split(" ");
      const path = e.slice(tab + 1);
      stages.set(path, { ...stages.get(path), [stage]: `${mode} ${oid}` });
    }
    if (r.code === 1 && !stages.size) throw new Error("git merge-tree reported a conflict and named no conflicted file");
    const paths = [...stages.keys()].sort();
    const out = { from, onto, sha: "", conflicts: [], stages, settled: [], generated: [], handover: conflictHandover(paths, { protectedList, srt }), person: [] };
    if (out.handover.length) return out;
    const marks = [`<<<<<<< ${from}`, `>>>>>>> ${onto}`];
    const declared = await box.generated(paths, onto);
    const merges = (await box.attributes(paths, "merge", onto)) ?? new Map(paths.map((p) => [p, "unread"]));
    const kinds = await git(["check-attr", `--source=${onto}`, "-z", ...PROSE_ATTRS, "--", ...paths]);
    const kind = kinds.code === 0 ? proseAttrs(kinds.stdout) : new Map();
    const blob = async (e) => (e ? textBlob(e.split(" ")[1]) : null);
    const rows = [];
    const put = async (p, mode, text) => {
      const id = await must(["hash-object", "-w", "--no-filters", "--stdin"], { input: text });
      rows.push(`${mode} ${id}\t${p}`);
    };
    for (const p of paths) {
      const st = stages.get(p);
      if (declared.has(p)) {
        rows.push(st[3] ? `${st[3]}\t${p}` : `0 ${"0".repeat(from.length)}\t${p}`);
        out.generated.push(p);
        continue;
      }
      const sides = [st[3], st[1], st[2]];
      if (sides.some((s) => s && !regularEntry(s))) {
        out.person.push({ path: p, why: "a symlink or submodule" });
        continue;
      }
      const texts = await Promise.all(sides.map(blob));
      if (sides.some((s, i) => s && texts[i] === null)) {
        out.person.push({ path: p, why: "a binary or Git LFS file" });
        continue;
      }
      if (sides.every(Boolean) && st[2].split(" ")[0] === st[3].split(" ")[0] && !merges.has(p)) {
        const how = isProse(p, kind.get(p)) ? sentenceMerge : jsonMerge;
        const text = await how({ ours: texts[0], base: texts[1], theirs: texts[2], dir: scratch });
        if (text !== null) {
          await put(p, st[2].split(" ")[0], text);
          out.settled.push(p);
          continue;
        }
      }
      const merged = await treeEntry(tree, p);
      const now = merged && regularEntry(merged) ? await blob(merged) : null;
      if (now !== null && now.split("\n").some((l) => marks.includes(l))) {
        out.conflicts.push(p);
        continue;
      }
      // One side deleted the file and the other changed it: git keeps the changed side with no marker, so Pendulum writes
      // its own around it, and the pass keeps it, adapts it or deletes the file.
      const kept = st[1] && !st[2] !== !st[3] ? (st[2] ? texts[2] : texts[0]) : null;
      if (kept !== null && now === kept) {
        const body = !kept || kept.at(-1) === "\n" ? kept : `${kept}\n`;
        await put(p, (st[2] || st[3]).split(" ")[0], st[2] ? `${marks[0]}\n${body}=======\n${marks[1]}\n` : `${marks[0]}\n=======\n${body}${marks[1]}\n`);
        out.conflicts.push(p);
        continue;
      }
      out.person.push({ path: p, why: "a conflict git writes without conflict markers (a rename or a move)" });
    }
    if (out.person.length) return out;
    const index = join(scratch, `draft-${process.pid}-${Date.now()}.index`);
    const env = { ...gitEnv(), GIT_INDEX_FILE: index };
    try {
      await must(["read-tree", tree], { env });
      if (rows.length) await must(["update-index", "-z", "--index-info"], { env, input: rows.map((x) => `${x}\0`).join("") });
      const merge = await must(["write-tree"], { env });
      const { name, email } = box.author;
      const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
      const left = out.conflicts.length ? `\n\nPendulum's draft: the conflicts in ${listed(out.conflicts)} are left for the conflict pass.` : "";
      out.sha = await must(["commit-tree", merge, "-p", from, "-p", onto, "-m", `Merge ${defaultBranch} into ${branch}${left}`], { env: { ...gitEnv(), ...who } });
    } finally {
      rmSync(index, { force: true });
    }
    if (out.settled.length) log(`merge: git's merge at sentence grain or of JSON values resolved the conflicts in ${listed(out.settled)}`);
    return out;
  };

  /** A regular file's entry (`<mode> <blob>`): mode 100644 or 100755. */
  const regularEntry = (e) => ["100644", "100755"].includes(String(e).split(" ")[0]);

  /** Blob `oid`'s UTF-8 text, or null when it is binary (a NUL in it), a Git LFS pointer, not UTF-8 or over readMaxBytes. */
  const textBlob = async (oid) => {
    const b = await git(["cat-file", "blob", oid], { encoding: "buffer", maxBytes: readMaxBytes });
    if (b.code !== 0 || b.truncated || !isUtf8(b.stdout) || b.stdout.includes(0)) return null;
    const text = b.stdout.toString("utf8");
    return parsePointer(text) ? null : text;
  };

  /**
   * #1206: the result of a conflict pass on `draft` (box.draft, the checkout put on its commit): the draft's tree with
   * each of its conflicted paths as the checkout's working tree has it now (a missing file is a deletion), built in the
   * checkout as the agent, in its sandbox, on a scratch index (git's own filters apply), and committed with parents the
   * draft's `from` and `onto` and Pendulum's identity, no hook run. Whatever the pass did with git (a commit, a reset, a
   * rebase or merge it started, another branch) is not read. The checkout is then put on that commit (putOn) and the
   * mirror takes it (take), where it is checked exactly: its parents are `from` and `onto`, it differs from the draft only
   * in the conflicted paths, and each conflicted path is a regular file or none, differs from the draft, and holds none of
   * the draft's marker lines. {sha, open: the paths that do not (`unchanged`, `marked`)} or {problem} when it cannot be
   * built or read.
   */
  box.result = async (draft) => {
    const { from, onto, conflicts } = draft;
    const { name, email } = box.author;
    const script = 'set -e; cd "$1"; i="$(git rev-parse --git-path pendulum-result.index)"; rm -f "$i"; trap \'rm -f "$i"\' EXIT; export GIT_INDEX_FILE="$i"; git read-tree "$2"; git update-index --add --remove -z --stdin; t="$(git write-tree)"; git -c user.name="$3" -c user.email="$4" commit-tree "$t" -p "$5" -p "$6" -m "$7"';
    const message = `Merge ${defaultBranch} into ${branch}`;
    const built = await exec(...backend(agentGitEnv).sandbox.git(["sh", "-c", script, "sh", checkout, draft.sha, name, email, from, onto, message], agentGitEnv), { env: agentGitEnv, input: conflicts.map((p) => `${p}\0`).join("") });
    const sha = built.code === 0 ? String(built.stdout).trim() : "";
    if (!sha) return { problem: `Pendulum could not build the merge from the conflicted files in the checkout: ${gitError(built.stderr) || `exit ${built.code}`}` };
    const on = await box.putOn(sha);
    if (on.code !== 0) return { problem: `the checkout could not be put on the merge Pendulum built (${sha.slice(0, 7)}): ${on.error}` };
    let head;
    try {
      head = await take();
    } catch (e) {
      return { problem: `the merge Pendulum built could not be read: ${e.message}` };
    }
    if (head !== sha) return { problem: `the checkout's head is ${head.slice(0, 7)}, not the merge Pendulum built (${sha.slice(0, 7)})` };
    const parents = (await must(["rev-list", "--parents", "-n", "1", sha])).split(" ").slice(1);
    if (parents.join(" ") !== `${from} ${onto}`) return { problem: `the merge Pendulum built has parents ${parents.map((x) => x.slice(0, 7)).join(", ")}, not ${from.slice(0, 7)} and ${onto.slice(0, 7)}` };
    const outside = (await names([draft.sha, sha])).filter((p) => !conflicts.includes(p));
    if (outside.length) return { problem: `the merge Pendulum built changes ${listed(outside)}, outside the conflicted files` };
    const marks = [`<<<<<<< ${from}`, `>>>>>>> ${onto}`];
    const unchanged = [];
    const marked = [];
    for (const p of conflicts) {
      const [was, now] = [await treeEntry(draft.sha, p), await treeEntry(sha, p)];
      if (now === was) unchanged.push(p);
      else if (now && !regularEntry(now)) marked.push(p);
      else if (now) {
        const text = await git(["cat-file", "blob", now.split(" ")[1]], { maxBytes: readMaxBytes });
        if (text.code !== 0 || text.truncated || String(text.stdout).split("\n").some((l) => marks.includes(l))) marked.push(p);
      }
    }
    return { sha, open: [...unchanged, ...marked].sort(), unchanged, marked };
  };

  /**
   * Fetch the default branch again: a branch found conflicting mid-stage is rebased onto where it is now. The base the
   * stage counts from (delta, the fix-pass fence, behind) moves with it; `start` (what this stage answers for) does not.
   */
  box.refresh = async () => {
    await netMust("fetch", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${defaultBranch}:refs/remotes/origin/${defaultBranch}`]);
    base = await must(["rev-parse", `refs/remotes/origin/${defaultBranch}`]);
    box.base = base;
    return base;
  };

  /** Whether a .gitattributes in `rev`'s tree routes any path through Git LFS (comment lines aside). */
  const routedAt = async (rev) => !!rev && (await git(lfsRoutedGrep(rev))).code === 0;

  /**
   * The commits whose Git LFS media a git in the checkout can check out this stage: `head`, the default branch as the
   * checkout has it (`base`: a rebase or merge the harness runs, in a conflict pass or on its own, goes onto it), and the
   * branch's commits on GitHub beyond the default branch (a rebase replays each one). With all their objects in the
   * checkout's store, no git there ever needs an LFS download, Pendulum's own or the harness's (#76).
   */
  /** The head the checkout's Git LFS media was last set up from (lfsSetup, lfsHandOver): what lfsOnRequest reads. */
  let lfsHead = null;
  const workingSet = async (head) => {
    const own = expected ? (await git(["rev-list", expected, "--not", base])).stdout.split("\n") : [];
    return [...new Set([head, base, ...own].map((r) => String(r || "").trim()).filter((r) => SHA.test(r)))];
  };

  /** Whether the checkout's git has a Git LFS smudge filter (in its own config or one it inherits). */
  const hasFilter = async () => {
    const r = await box.agentGit(["config", "--get-regexp", "^filter\\.lfs\\.(process|smudge)$"]);
    return r.code === 0 && !!String(r.stdout).trim();
  };

  /**
   * Git LFS in the agent's checkout, set up from the mirror: the filters installed and the endpoint's access mode
   * written in the git sandbox when `head` or the default branch routes files through LFS, then the hand-over of the
   * stage's working set (workingSet). {used: false} when neither does; only a missing git-lfs is not ok; a failed fetch
   * is a warning (pointer files stay).
   */
  box.lfsSetup = async (head, { timeoutMs, onProgress = null } = {}) => {
    if (!(await routedAt(head)) && !(await routedAt(base))) return { used: false, ok: true, reason: "", warning: "" };
    lfsHead = head;
    if (!(await lfsVersion())) return { used: true, ok: false, reason: "this repository's .gitattributes uses Git LFS and git-lfs is not installed here (install git-lfs on the runner or machine)", warning: "" };
    const endpoint = lfsEndpoint(remote);
    const setup = await box.agentGit(["lfs", "install", "--local", "--force"]);
    if (setup.code !== 0) return { used: true, ok: false, reason: commandFailed("git lfs install failed in the checkout", setup).message, warning: "" };
    if (endpoint) await box.agentGit(["config", `lfs.${endpoint}.access`, "basic"]);
    // The checkout's own git (the harness's rebase or merge) smudges with the working tree's .lfsconfig, which can
    // include an object no stage handed over or name another endpoint: pinned to the repository's own endpoint (its
    // .git/config outranks .lfsconfig, and no sandbox writes it), git-lfs there fails at once for want of a credential
    // rather than retrying an endpoint that does not answer, and with download errors skipped the file stays a pointer
    // instead of failing the command. No credential is added.
    for (const [k, v] of [...(lfsPinConfig(remote) || []), ["lfs.skipdownloaderrors", "true"]]) await box.agentGit(["config", k, v]);
    return { used: true, ok: true, reason: "", warning: await handOver(await workingSet(head), { timeoutMs, onProgress }) };
  };

  /**
   * The working set's media (workingSet) for a checkout Pendulum has moved (`head`: its rebase, its catch-up merge) or
   * whose default branch moved (`head` null), after lfsSetup. The checkout's git config is never changed here: it is
   * pinned by then. {used: false} only when neither `head` nor the default branch routes files through LFS; else
   * {used: true, warning}, "" when the media arrived. Routing that arrived after the stage set up (the checkout has no
   * LFS filter) is said in the warning: the objects go to the store, the files stay pointers until the next stage.
   */
  box.lfsHandOver = async (head, { timeoutMs, onProgress = null } = {}) => {
    if (!(await routedAt(head)) && !(await routedAt(base))) return { used: false, warning: "" };
    const what = `${(head || base).slice(0, 7)} routes files through Git LFS`;
    if (head) lfsHead = head;
    if (!(await lfsVersion())) return { used: true, warning: `${what} and git-lfs is not installed here; they stay pointer files` };
    const revs = await workingSet(head);
    if (await hasFilter()) return { used: true, warning: await handOver(revs, { timeoutMs, onProgress }) };
    const failed = await handOver(revs, { timeoutMs, checkout: false, onProgress });
    return { used: true, warning: [`${what}, which this stage's checkout was not set up for: its objects are in the checkout's store and the files stay pointers until the next stage sets Git LFS up`, failed].filter(Boolean).join("; ") };
  };

  /**
   * The Git LFS objects commit `sha`'s `.lfsconfig` fetches, brought into the checkout's store (handOver, no `git lfs
   * checkout`, the task card's left-out count untouched) for a scratch run on it (base-runs.mjs `store`): a warning, or
   * "" when they arrived or `sha` routes nothing through Git LFS.
   */
  box.lfsStore = async (sha, { timeoutMs } = {}) => {
    if (!(await routedAt(sha))) return "";
    if (!(await lfsVersion())) return `${sha.slice(0, 7)} routes files through Git LFS and git-lfs is not installed here`;
    return handOver([sha], { timeoutMs, checkout: false, leftOut: false });
  };

  /**
   * What a default Git LFS fetch brings at `rev`, as the repository declares it in the `.lfsconfig` of that commit
   * (#1074): the object ids of the files `lfs.fetchinclude` and `lfs.fetchexclude` keep, or null when it declares
   * neither (every file is kept). The same two reads doctor's figure makes (lfs.mjs includedOids):
   * the file from the commit in the mirror, never from a working tree, and only those two keys of it, which can
   * narrow the download or leave it whole and nothing else (the endpoint stays pinned, lfsPinArgs); the paths matched
   * by git-lfs itself, not by a copy of its rules. Null too when git-lfs could not list them: the download stays whole.
   */
  const inclusions = new Map();
  const includedAt = async (rev) => {
    if (inclusions.has(rev)) return inclusions.get(rev);
    // A command that cannot start (a value past the system's argument limit) is a read that failed: the set stays whole.
    const mirrored = (args) => git(args, { maxBytes: readMaxBytes }).catch(() => ({ code: 1, stdout: "" }));
    const ids = await includedOids(mirrored, rev);
    inclusions.set(rev, ids);
    return ids;
  };

  /**
   * The Git LFS pointers in `revs`' trees that each commit's own declaration includes (includedAt): {found: "<oid>
   * <size>" to {oid, size, blob} (the pointer's blob in the mirror), warning}: two pointers that give one object
   * different sizes are two entries, so the false one can never stand for the true one. A pointer every commit leaves out is not in it: its
   * file stays a pointer in the checkout.
   * Read from the mirror's own objects, in three bounded reads: the trees' blobs, their sizes (`--batch-check`), and only
   * the blobs of at most 1024 bytes, kept when their text is a pointer. A read cut at `readMaxBytes` is said in
   * `warning`: the pointers it would have named stay pointer files, never silently.
   */
  const pointersOf = async (revs, { declared = true, timeoutMs, signal = null } = {}) => {
    const bound = { maxBytes: readMaxBytes, timeoutMs, signal };
    const left = { files: 0, bytes: 0 };
    const cut = [];
    const blobs = new Set();
    const byRev = new Map();
    for (const rev of revs) {
      const own = new Set();
      byRev.set(rev, own);
      const ls = await git(["ls-tree", "-r", "-z", rev], bound);
      if (ls.truncated) cut.push(`the tree of ${rev.slice(0, 7)}`);
      if (ls.code !== 0 && !ls.truncated) continue;
      const entries = ls.stdout.split("\0");
      // A cut read's last entry may be partial.
      for (const e of ls.truncated ? entries.slice(0, -1) : entries) {
        const m = /^\d+ blob ([0-9a-f]{40,64})\t/.exec(e);
        if (m) own.add(m[1]);
        if (m) blobs.add(m[1]);
      }
    }
    const found = new Map();
    const pointer = new Map();
    const said = () => (cut.length ? `${cut.join(", ")} could not be read whole (over ${readMaxBytes} bytes), so some Git LFS files may stay pointers` : "");
    if (!blobs.size) return { found, left, warning: said() };
    const check = await git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { ...bound, input: `${[...blobs].join("\n")}\n` });
    if (check.truncated) cut.push("the sizes of their files");
    const lines = check.stdout.split("\n");
    const small = (check.truncated ? lines.slice(0, -1) : lines).map((l) => l.split(" ")).filter(([id, t, n]) => SHA.test(id) && t === "blob" && Number(n) <= 1024).map(([id]) => id);
    if (!small.length) return { found, left, warning: said() };
    const out = await git(["cat-file", "--batch"], { ...bound, input: `${small.join("\n")}\n`, encoding: "buffer" });
    if (out.truncated) cut.push("their pointer files");
    const buf = out.stdout;
    const head = Buffer.from(`${POINTER_HEAD}\n`);
    const legacy = Buffer.from(`${LEGACY_POINTER_HEAD}\n`);
    for (let i = 0; i < buf.length; ) {
      const nl = buf.indexOf(10, i);
      if (nl < 0) break;
      const [id, type, size] = buf.subarray(i, nl).toString("utf8").split(" ");
      if (type !== "blob" || !size) {
        i = nl + 1;
        continue;
      }
      const n = Number(size);
      if (nl + 1 + n > buf.length) break;
      const body = buf.subarray(nl + 1, nl + 1 + n);
      const p = body.subarray(0, head.length).equals(head) || body.subarray(0, legacy.length).equals(legacy) ? parsePointer(body.toString("utf8")) : null;
      if (p) pointer.set(id, p.oid);
      if (p && !found.has(pointerKey(p))) found.set(pointerKey(p), { ...p, blob: id });
      i = nl + 1 + n + 1;
    }
    // Each commit's own declaration decides for the pointers in its tree; one that any of them includes is kept.
    if (!declared) return { found, left: { files: 0, bytes: 0 }, warning: said() };
    const kept = new Set();
    for (const [rev, own] of byRev) {
      const included = await includedAt(rev);
      for (const b of own) if (pointer.has(b) && (!included || included.has(pointer.get(b)))) kept.add(pointer.get(b));
    }
    for (const [key, p] of [...found]) {
      if (kept.has(p.oid)) continue;
      found.delete(key);
      left.files += 1;
      left.bytes += p.size;
    }
    return { found, left, warning: said() };
  };

  /**
   * The checkout's Git LFS store, `<git dir>/lfs/objects`, as git named its git directory the first time it was asked
   * (lfsSetup, before any harness runs), as the agent in its git sandbox. Asked once: while a harness runs in a bwrap
   * sandbox (an agent's request for Git LFS files, lfsOnRequest), bwrap's mount points for the paths it keeps
   * read-only that do not exist (`.git/commondir`) are empty files on the host, and git reads such a commondir as broken.
   * null when git could not name it.
   */
  let checkoutObjects = null;
  const objectsDir = async (timeoutMs) => {
    if (checkoutObjects) return checkoutObjects;
    const r = await exec(...backend(agentGitEnv).sandbox.git(["git", "-C", checkout, "rev-parse", "--absolute-git-dir"], agentGitEnv), { env: agentGitEnv, timeoutMs });
    const d = String(r.stdout || "").trim();
    if (r.code === 0 && isAbsolute(d)) checkoutObjects = join(d, "lfs", "objects");
    return checkoutObjects;
  };

  /** The objects in the checkout's Git LFS store, oid to size in bytes (read in its sandbox; empty when none). */
  const checkoutStore = async (timeoutMs) => {
    const d = await objectsDir(timeoutMs);
    if (!d) return new Map();
    const r = await exec(...backend(agentGitEnv).sandbox.git(["sh", "-c", '[ -d "$1" ] || exit 0; cd "$1" && find . -type f -exec wc -c {} +', "sh", d], agentGitEnv), { env: agentGitEnv, timeoutMs });
    const sizes = new Map();
    if (r.code !== 0) return sizes;
    for (const l of String(r.stdout).split("\n")) {
      const m = /^\s*(\d+) \.\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{64})$/.exec(l);
      if (m) sizes.set(m[2], Number(m[1]));
    }
    return sizes;
  };

  /** A pointer's key: its object and the size it gives it. */
  const pointerKey = (p) => `${p.oid} ${p.size}`;

  /** Size of an object in the mirror's Git LFS store, or -1. */
  const mirrorSize = (oid) => {
    try {
      return statSync(join(mirror, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid)).size;
    } catch {
      return -1;
    }
  };

  /**
   * Pendulum's git in a repository of this stage's own whose Git LFS storage is the machine's store (`lfs.storage` in
   * its own config: on the command line it would reach the remote's side of a path remote too), or null when it could
   * not be made. It borrows the mirror's git objects, so the tree a download names is there; nothing but git-lfs's
   * downloads ever writes through it.
   */
  let storeGit = null;
  const sharedGit = async () => {
    if (storeGit) return storeGit;
    const dir = join(scratch, "lfs-fetch");
    const run = (args, opts = {}) => exec("git", ["-C", dir, ...args], { env: gitEnv(), maxBytes: 64 * 1024 * 1024, ...opts });
    mkdirSync(dir, { recursive: true });
    for (const args of [["init", "-q", "--bare"], ["config", "remote.origin.url", remote], ["config", "lfs.storage", shared.dir]]) if ((await run(args)).code !== 0) return null;
    // The mirror's objects and, named here too, the ones the mirror itself borrows (the seed's): git-lfs reads a
    // repository's alternates, not those of its alternates (probed on git-lfs 3.7.1).
    let borrowed = "";
    try {
      borrowed = readFileSync(join(mirror, "objects", "info", "alternates"), "utf8");
    } catch {
      // the mirror borrows nothing
    }
    writeFileSync(join(dir, "objects", "info", "alternates"), `${join(mirror, "objects")}\n${borrowed}`);
    storeGit = run;
    return run;
  };

  const NO_TIME = "no time was left in the stage to hand the Git LFS objects over";
  const NO_CHECKOUT = "no time was left in the stage for git lfs checkout; the files stay pointers";
  const FETCH_OUT = "the Git LFS fetch ran out of the stage's time";
  const STOPPED = "the stage stopped listening for Git LFS requests; the files stay pointers";
  const LOCK_OUT = "the stage's time ran out while another stage's Git LFS download held this machine's store; the files stay pointers";

  /**
   * The download of the pointers `absent`, into the machine's store when there is one (its lock held), else, or with
   * `mirrorOnly`, into the mirror: within `ms()`, as a process group (NET). Its warnings: [] when git-lfs fetched them
   * all.
   */
  const download = async (absent, ms, { mirrorOnly = false, signal = null } = {}) => {
    // Exactly the missing pointers, in a tree of Pendulum's own in the mirror: git-lfs fetches what a tree points to.
    // One entry per object (two pointers may give it different sizes; what arrives is checked against each).
    const one = [...new Map(absent.map((p) => [p.oid, p])).values()];
    const tree = await git(["mktree"], { input: one.map((p) => `100644 blob ${p.blob}\t${p.oid}\n`).join("") });
    const { name, email } = box.author;
    const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
    const wants = tree.code === 0 ? await git(["commit-tree", tree.stdout.trim(), "-m", "Git LFS objects to fetch"], { env: { ...gitEnv(), ...who } }) : tree;
    const into = (!mirrorOnly && shared && (await sharedGit())) || git;
    // The tree's paths are oids: no path filter of the repository's (lfs.fetchinclude and lfs.fetchexclude, which a
    // branch's .lfsconfig may set) may drop them here; the repository's declaration chose them already (pointersOf).
    // Command-line config outranks .lfsconfig.
    const fetched = wants.code === 0 ? await into([...lfsPinArgs(remote), "-c", "lfs.fetchinclude=", "-c", "lfs.fetchexclude=", "lfs", "fetch", "origin", wants.stdout.trim()], { ...NET, timeoutMs: ms(), signal }) : wants;
    if (fetched.stopped) return [STOPPED];
    if (fetched.timedOut) return [FETCH_OUT];
    if (fetched.code === 0) return [];
    // Why, from GitHub's Git LFS batch API asked for the same download, as for an upload (lfsRefusal), never from
    // git-lfs's words.
    const why = await lfsRefusal(wants.code === 0 ? await lfsBatch(lfsEndpoint(remote), token(), absent, { operation: "download" }) : null, box.lfsCheck?.judge);
    return [why.refused ? `Git LFS refused the download${why.quota ? " (quota)" : ""}${why.said}` : `Git LFS objects could not be fetched (exit ${fetched.code})`];
  };

  /**
   * The objects `list` names (store paths) from the Git LFS store at `root` into the checkout's store, as the agent,
   * within `ms()`: tar's archive streams into the agent's unpacker, so no object is ever held whole in Pendulum's
   * memory, whatever the objects' size (#1085). Whether they all arrived.
   */
  const shipFrom = async (root, list, { ms, over, signal = null }) => {
    // The checkout's store, made as the agent; the objects unpacked into it as the agent by Pendulum's own unpacker
    // (untar.mjs: GNU tar cannot make nested directories in the agent's unit on Ubuntu 26.04, #102).
    const wrap = (inner) => backend(agentGitEnv).sandbox.git(inner, agentGitEnv);
    const objects = over() ? null : await objectsDir(ms());
    const dest = objects ? await exec(...wrap(["mkdir", "-p", objects]), { env: agentGitEnv, timeoutMs: ms() }) : { code: 1 };
    if (dest.code !== 0 || dest.timedOut || !isAbsolute(objects) || over()) return false;
    const tar = spawn("tar", ["-C", root, "--null", "-T", "-", "-cf", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    const packed = new Promise((done) => {
      tar.on("error", () => done(1));
      tar.on("close", (code) => done(code));
    });
    tar.stdin.on("error", () => {});
    tar.stdout.on("error", () => {});
    tar.stdin.end(`${list.join("\0")}\0`);
    try {
      const put = await untarAsAgent(tar.stdout, objects, { env: agentGitEnv, wrap, timeoutMs: ms() ?? 0, signal });
      return put.code === 0 && !put.timedOut && !put.stopped && (await packed) === 0;
    } finally {
      if (tar.exitCode === null && tar.signalCode === null) tar.kill("SIGKILL");
    }
  };

  /** How often a download's progress is told (handOver `onProgress`). */
  const PROGRESS_MS = 3_000;

  /**
   * The media of `revs`' trees for the checkout, all of what the repository's declaration includes (pointersOf)
   * whatever its size. Only the objects its store lacks, matched by each pointer's oid and size, are handled.
   * - From the machine's store (lfs-store.mjs; none on a runner) each object is taken as a copy of this stage's own and
   *   checked there (its size the pointer's, its SHA-256 its name); only checked copies cross to the checkout, so what
   *   another stage does to the store meanwhile cannot change or break this hand-over. A pointer that names a whole
   *   object with another size is satisfied by no object: its file stays a pointer, and nothing is deleted for it.
   * - What neither the mirror nor the store holds is downloaded with Pendulum's token into the store, under its lock, so
   *   stages that start together download each object once. A waiter reads what the holder brought; once none of its
   *   own objects has grown in the store for `lfsStallMs` (LOCK_STALL_MS), the holder is fetching something else, and
   *   the waiter downloads its own into its mirror. Only the holder deletes from the store, and only a file whose
   *   SHA-256 is not its name.
   * - Then (`checkout`) `git lfs checkout` runs.
   * All within `timeoutMs` and the stage's end (`deadlineAt`), the wait for the lock included; what did arrive is
   * handed over even when the download failed. `onProgress({doneBytes, totalBytes})`: called once when the total is
   * known (the bytes this stage must download or wait for, after the declaration; 0 when nothing is missing), every
   * PROGRESS_MS while they arrive, counted object by object, and once at the end. A warning, or "".
   */
  const handOver = (revs, { timeoutMs, checkout: co = true, onProgress = null, leftOut = true } = {}) => {
    // Counted from the call: a wait behind an agent's request (oneAtATime) spends this hand-over's time, not more.
    const until = Math.min(deadlineAt, Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity);
    return oneAtATime(async () => {
      const over = () => Number.isFinite(until) && until <= Date.now();
      if (!revs.length) return "";
      if (over()) return co ? `${NO_TIME}; ${NO_CHECKOUT}` : NO_TIME;
      const wanted = await pointersOf(revs);
      // What the repository's declaration left out of this checkout (#1074): the task card names the on-demand fetch.
      if (leftOut) box.lfsLeftOut = wanted.left.files ? wanted.left : null;
      return (await bring([...wanted.found.values()], { until, checkout: co, onProgress, warnings: wanted.warning ? [wanted.warning] : [] })).warning;
    });
  };

  /** Pendulum's Git LFS hand-overs and the agent's requests (lfsOnRequest), one at a time: each reads the checkout's store. */
  let lfsChain = Promise.resolve();
  const oneAtATime = (fn) => {
    const run = lfsChain.then(fn, fn);
    lfsChain = run.catch(() => {});
    return run;
  };

  /**
   * The pointers `list` for the checkout (handOver's body, and lfsOnRequest's): those its store lacks downloaded where
   * nothing holds them, shipped in, then (`checkout`) `git lfs checkout`. `admit(bytes)`, when given, is asked once the
   * bytes to download are known and before any is: false downloads and ships nothing. Within `until`.
   * {warning, missing, downloadBytes, admitted}.
   */
  const bring = async (list, { until, checkout: co = true, onProgress = null, admit = null, warnings = [], signal = null } = {}) => {
    const ms = () => (Number.isFinite(until) ? Math.max(1, until - Date.now()) : undefined);
    const over = () => !!signal?.aborted || (Number.isFinite(until) && until <= Date.now());
    const have = await checkoutStore(ms());
    const missing = list.filter((p) => have.get(p.oid) !== p.size);
    const inMirror = (p) => mirrorSize(p.oid) === p.size;
    // This stage's checked copies of the store's objects (shared.take): only those cross to the checkout.
    const staged = join(scratch, "lfs-staged");
    const taken = new Set();
    // Pointers whose oid the store holds whole with another size: no object satisfies them.
    const unsatisfied = new Set();
    // Store files whose SHA-256 was not their name when taken: the lock's holder looks at them again (shared.drop).
    const damaged = new Set();
    /** Those of `list` that neither the mirror nor the machine's store holds for this stage. */
    const lacking = async (list) => {
      const out = [];
      for (const p of list) {
        if (inMirror(p) || taken.has(pointerKey(p)) || unsatisfied.has(pointerKey(p))) continue;
        const got = shared ? await shared.take(p, staged) : "absent";
        if (got === "ok") taken.add(pointerKey(p));
        else if (got === "size") unsatisfied.add(pointerKey(p));
        else {
          if (got === "damaged") damaged.add(p.oid);
          out.push(p);
        }
      }
      return out;
    };
    let absent = await lacking(missing);
    const all = absent;
    const totalBytes = all.reduce((n, p) => n + p.size, 0);
    if (admit && !admit(totalBytes)) return { warning: "", missing: missing.length, downloadBytes: totalBytes, admitted: false };
    const tell = () => {
      if (!onProgress) return;
      const left = all.filter((p) => !inMirror(p) && !taken.has(pointerKey(p)) && !(shared && shared.size(p.oid) === p.size)).reduce((n, p) => n + p.size, 0);
      try {
        onProgress({ doneBytes: totalBytes - left, totalBytes });
      } catch {
        // a progress line never fails the hand-over
      }
    };
    tell();
    if (absent.length && over()) warnings.push(NO_TIME);
    else if (absent.length) {
      const ticking = onProgress ? setInterval(tell, PROGRESS_MS) : null;
      ticking?.unref?.();
      try {
        if (shared) {
          // While waiting: has any of this stage's objects grown in the store within the last lfsStallMs?
          const own = absent.map((p) => p.oid);
          let seen = shared.pending(own);
          let since = Date.now();
          const stalled = () => {
            const now = shared.pending(own);
            if (now !== seen) [seen, since] = [now, Date.now()];
            return !!signal?.aborted || Date.now() - since >= lfsStallMs;
          };
          // One stage downloads into the machine's store at a time: what another brought while this one waited is
          // read again under the lock, and only the rest is downloaded.
          const got = await shared.locked(
            async () => {
              for (const oid of damaged) await shared.drop(oid);
              damaged.clear();
              absent = await lacking(absent);
              if (!absent.length) return [];
              shared.sweep();
              try {
                return await download(absent, ms, { signal });
              } finally {
                shared.sweep();
              }
            },
            { until, stalled },
          );
          if (got.held) warnings.push(...got.value);
          else if (signal?.aborted) warnings.push(STOPPED);
          else if (got.why === "deadline") {
            // Only when what this stage needs did not arrive while it waited.
            absent = await lacking(absent);
            if (absent.length) warnings.push(LOCK_OUT);
          } else {
            // Another stage holds the store for objects this one does not need: its own come into its mirror.
            absent = await lacking(absent);
            if (absent.length) warnings.push(...(await download(absent, ms, { mirrorOnly: true, signal })));
          }
        } else warnings.push(...(await download(absent, ms, { signal })));
      } finally {
        if (ticking) clearInterval(ticking);
      }
      absent = await lacking(absent);
      tell();
    }
    if (unsatisfied.size) warnings.push(`Git LFS pointers name an object with another size, so their files stay pointers: ${[...unsatisfied].slice(0, 5).map((k) => k.slice(0, 12)).join(", ")}`);
    // Only what the checkout's store lacks crosses over, replacing a file of the wrong size there.
    const path = (p) => `${p.oid.slice(0, 2)}/${p.oid.slice(2, 4)}/${p.oid}`;
    const fromMirror = [...new Set(missing.filter(inMirror).map(path))];
    const fromStore = [...new Set(missing.filter((p) => !inMirror(p) && taken.has(pointerKey(p))).map(path))];
    for (const [root, list] of [[join(mirror, "lfs", "objects"), fromMirror], [staged, fromStore]]) {
      if (!list.length) continue;
      if (over()) warnings.push(NO_TIME);
      else if (!(await shipFrom(root, list, { ms, over, signal }))) warnings.push(over() ? NO_TIME : "Git LFS objects could not be handed to the checkout");
    }
    if (co && over()) warnings.push(NO_CHECKOUT);
    else if (co) {
      const done = await box.agentGit(["lfs", "checkout"], { timeoutMs: ms() });
      if (done.timedOut) warnings.push(NO_CHECKOUT);
      else if (done.code !== 0) warnings.push("git lfs checkout failed in the checkout; the run goes on with pointer files");
    }
    return { warning: [...new Set(warnings)].join("; "), missing: missing.length, downloadBytes: totalBytes, admitted: true };
  };

  /**
   * The Git LFS files the agent asked for (#1074, lfs-request.mjs): the pointers of this stage's commits (workingSet of
   * the head last set up) whose paths `patterns` match, by git-lfs's own matcher and whatever the repository's
   * `.lfsconfig` leaves out, brought into the checkout's store as handOver brings media (the machine's store, its lock,
   * the SHA-256 check, as the agent); the agent's helper checks them out. Over `limit` (LFS_FETCH_WARN_BYTES) to download
   * only with `large`. Within `timeoutMs` and the stage's end. {outcome: "done"|"refused", reason, files, bytes (the matched
   * files' size), downloadBytes, warning}.
   */
  const asked = { requests: 0, bytes: 0 };
  // The most one listing of the agent's patterns may take: a few runs of `*` against long names already take seconds.
  const LFS_MATCH_MS = 60_000;
  box.lfsOnRequest = (patterns, { large = false, limit = LFS_FETCH_WARN_BYTES, ceiling = LFS_REQUEST_CEILING, timeoutMs, onProgress = null, signal = null } = {}) => {
    // Counted from the call: the wait behind a hand-over (oneAtATime) is this request's time too.
    const until = Math.min(deadlineAt, Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity);
    const ms = () => (Number.isFinite(until) ? Math.max(1, until - Date.now()) : undefined);
    const mb = (n) => Math.round(n / 1048576);
    return oneAtATime(async () => {
      const refused = (reason, more = {}) => ({ outcome: "refused", reason, files: 0, bytes: 0, downloadBytes: 0, warning: "", ...more });
      if (signal?.aborted) return refused(STOPPED);
      if (++asked.requests > ceiling.requests) return refused(`this stage has answered its ${ceiling.requests} Git LFS requests`);
      // The trees the checkout holds: its head's and the default branch's, each listed once.
      const revs = [];
      const trees = new Set();
      for (const rev of [lfsHead, base]) {
        const t = SHA.test(String(rev || "")) ? await git(["rev-parse", "--verify", "-q", `${rev}^{tree}`], { timeoutMs: ms(), signal }) : { code: 1 };
        if (t.code !== 0 || trees.has(t.stdout.trim())) continue;
        trees.add(t.stdout.trim());
        revs.push(rev);
      }
      if (!revs.length || !(await lfsVersion())) return refused("this stage's checkout has no Git LFS files to fetch");
      // git-lfs's matcher on the agent's patterns, bounded by the request's time and ended with the stage's listener; a
      // process group named in the stage's usage directory (NET), so a killed stage leaves none running.
      let slow = false;
      const mirrored = async (args) => {
        const r = await git(args, { maxBytes: readMaxBytes, ...NET, timeoutMs: Math.min(ms() ?? LFS_MATCH_MS, LFS_MATCH_MS), signal }).catch(() => ({ code: 1, stdout: "" }));
        slow ||= !!(r.timedOut || r.stopped);
        return r;
      };
      const names = new Set();
      const keys = new Set();
      for (const rev of revs) {
        const files = await fetchListed(mirrored, rev, { include: patterns.join(",") });
        if (signal?.aborted) return refused(STOPPED);
        if (!files) return refused(slow ? "git-lfs ran out of time matching those patterns" : "git-lfs could not list the files those patterns match");
        for (const f of files) {
          names.add(f.name);
          keys.add(pointerKey(f));
        }
      }
      const every = await pointersOf(revs, { declared: false, timeoutMs: ms(), signal });
      const list = [...every.found.values()].filter((p) => keys.has(pointerKey(p)));
      if (signal?.aborted) return refused(STOPPED);
      if (!list.length) return refused("no Git LFS file of this stage's commits matches those patterns");
      const bytes = list.reduce((n, p) => n + p.size, 0);
      const counts = { files: names.size, bytes };
      if (bytes > ceiling.requestBytes) return refused(`${names.size} file(s) match, ${mb(bytes)} MB: one request brings at most ${mb(ceiling.requestBytes)} MB, even with --large; name fewer files`, counts);
      if (asked.bytes + bytes > ceiling.stageBytes) return refused(`${names.size} file(s) match, ${mb(bytes)} MB: this stage's requests bring at most ${mb(ceiling.stageBytes)} MB together, and ${mb(asked.bytes)} MB came already`, counts);
      const got = await bring(list, { until, checkout: false, onProgress, signal, admit: (n) => large || n <= limit });
      if (!got.admitted) return refused(`${names.size} file(s) match, ${mb(got.downloadBytes)} MB to download: run it again with --large to fetch that much`, { ...counts, downloadBytes: got.downloadBytes });
      asked.bytes += bytes;
      return { outcome: got.warning ? "refused" : "done", reason: got.warning, ...counts, downloadBytes: got.downloadBytes, warning: got.warning };
    });
  };

  /**
   * Put the checkout on Pendulum's own rebase `sha` (rebase mode, once pushed) with its media: pointer files first
   * (putOn), then the hand-over (lfsHandOver). {code, error, warning}.
   */
  box.putOnFromMirror = async (name, sha, opts = {}) => {
    await box.feed({ [name]: sha });
    const on = await box.putOn(`refs/pendulum/${name}`);
    if (on.code !== 0) return { ...on, warning: "" };
    return { ...on, warning: (await box.lfsHandOver(sha, opts)).warning };
  };

  /**
   * The branch brought up to date with the default branch when GitHub's default changed a workflow file since `head`'s
   * base. GitHub refuses a token without the Workflows permission (the local token, the App) a branch whose workflow
   * files are a version no branch on GitHub has any more, which is what a run cut before such a change carries (#2579).
   * Pendulum merges in its own mirror (git merge-tree, no worktree, no hooks) with its own identity. Returns {head} (no
   * change), {head, merged} (the merge commit) or {head, conflict} (the merge conflicts; head unchanged). A default
   * branch that cannot be read or merged changes nothing: the push goes as it would have.
   */
  const catchUp = async (head) => {
    // Read from the server each time (never a remote-tracking ref). Unmoved since Pendulum read it, only a head cut from
    // an older default (a resumed branch) can lag behind it.
    const now = await serverHead(defaultBranch).catch(() => "");
    if (!SHA.test(now)) return { head };
    const has = async (c) => (await git(["cat-file", "-e", `${c}^{commit}`])).code === 0;
    let tip = now;
    if (!(await has(now))) {
      if ((await net("fetch", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${defaultBranch}:refs/pendulum/default-now`])).code !== 0) return { head };
      // It moved again between the read and the fetch: the fetched head, then.
      if (!(await has(now))) tip = (await git(["rev-parse", "--verify", "-q", "refs/pendulum/default-now^{commit}"])).stdout.trim();
    }
    if (!SHA.test(tip)) return { head };
    // From here on every answer names that head (`tip`): what the push measures a move onto the default branch against.
    const mb = (await git(["merge-base", head, tip])).stdout.trim();
    // Nothing to merge (the branch already has the default), or nothing of the branch's own to merge it into: a merge
    // there would be Pendulum's alone, a commit whose tree is the default branch's.
    if (!SHA.test(mb) || mb === tip || mb === head) return { head, tip };
    const paths = (await names([mb, tip]).catch(() => [])).filter((f) => f.startsWith(WORKFLOWS_DIR));
    if (!paths.length) return { head, tip };
    // From here on the mirror's default branch is the one GitHub has now: the bundle, media and scope checks count from it.
    await must(["update-ref", `refs/remotes/origin/${defaultBranch}`, tip]);
    base = tip;
    box.base = tip;
    const m = await git(["merge-tree", "--write-tree", head, tip]);
    if (m.code === 1) return { head, tip, conflict: { default: tip, paths } };
    const tree = m.code === 0 ? m.stdout.split("\n")[0].trim() : "";
    if (!SHA.test(tree)) return { head, tip };
    const { name, email } = box.author;
    const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
    const sha = await must(["commit-tree", tree, "-p", head, "-p", tip, "-m", `Merge ${defaultBranch} into ${branch}\n\n${defaultBranch} changed ${paths.join(", ")} since this branch's base.`], { env: { ...gitEnv(), ...who } });
    return { head: sha, tip, merged: { default: tip, paths } };
  };

  /**
   * The agent's `head` on top of Pendulum's own unsynced merge (`unsynced`): the merge itself when the checkout made
   * nothing since, else the agent's new commits merged onto it (merge-tree, Pendulum's identity), so the pushed branch
   * only moves forward. Null when `head` is not built on what the merge was made from, or the merge conflicts: the
   * push then goes as it would have.
   */
  const onUnsynced = async (head) => {
    if (!unsynced || unsynced.to !== expected || head === expected) return null;
    if ((await git(["merge-base", "--is-ancestor", unsynced.from, head])).code !== 0) return null;
    if (head === unsynced.from) return unsynced.to;
    const m = await git(["merge-tree", "--write-tree", unsynced.to, head]);
    const tree = m.code === 0 ? m.stdout.split("\n")[0].trim() : "";
    if (!SHA.test(tree)) return null;
    const { name, email } = box.author;
    const who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
    return must(["commit-tree", tree, "-p", unsynced.to, "-p", head, "-m", `Merge the checkout's new commits into ${branch}\n\nThe checkout could not take Pendulum's merge of ${defaultBranch} (${unsynced.to.slice(0, 7)}).`], { env: { ...gitEnv(), ...who } });
  };

  /**
   * Put the agent's checkout on `head`, Pendulum's merge (fast-forward only, in its sandbox, no hooks), so its next
   * commits build on it. One that cannot (uncommitted edits in the way) is recorded in `unsynced`: the next push builds
   * on the merge (onUnsynced) rather than replacing it. `from`: the agent's head the merge was made from.
   */
  const sync = async (head, from) => {
    try {
      await box.feed({ merged: head });
      // Old bytes on a read-only path (a HEAD the agent's sandbox moved without them) would stop the fast-forward.
      if (box.restoreReadOnly) await box.restoreReadOnly().catch((e) => log(`the read-only paths could not be put back before taking the merge: ${String(e?.message || e).slice(0, 160)}`));
      box.synced = (await agentMove(["git", "-C", checkout, "-c", "core.hooksPath=/dev/null", "merge", "--ff-only", "-q", "refs/pendulum/merged"])).code === 0;
    } catch {
      box.synced = false;
    }
    unsynced = box.synced ? null : { from, to: head };
    // The default branch's media the merge brought, handed over: the merge left them as pointers, and a checkout that
    // could not take it may still merge or rebase onto the default branch itself.
    box.lfsWarning = (await box.lfsHandOver(head).catch(() => ({ warning: "Git LFS objects could not be handed to the checkout" }))).warning;
  };

  /** The workflow files the branch itself changed since its merge-base with the default branch that still differ from it. */
  const workflowOwn = async (head) => {
    const differ = (await names([base, head]).catch(() => [])).filter((f) => f.startsWith(WORKFLOWS_DIR));
    const own = (await names([`${base}...${head}`]).catch(() => [])).filter((f) => f.startsWith(WORKFLOWS_DIR));
    return own.filter((f) => differ.includes(f));
  };

  /**
   * The worker's hand-over of protected paths as Pendulum publishes it (checkHandover), checked against the tree of the
   * branch as GitHub has it (the default branch's when there is none): {ok: true, patch, files} or {ok: false, problem};
   * with `keep`, the result's files' bytes too (`kept`), for the validation that applies it (handoff.mjs handoverLeg).
   */
  box.handover = async (patch, { keep = false } = {}) => checkHandover(git, { patch, tree: expected || base, index: join(scratch, `handover-${Date.now()}.index`), against: expected ? branch : defaultBranch, protectedList, keep });

  /**
   * Whether `ref`, the branch of an open hand-over PR (`pendulum-handover/<issue>`, #1181), carries `checked` (a
   * box.handover result) as it is: its head fetched, then handoverCarried. false when it cannot be fetched.
   */
  box.handoverCarries = async (ref, checked) => {
    const local = "refs/pendulum/handover-pr";
    if ((await net("fetch", ["fetch", "-q", "--no-tags", "origin", `+refs/heads/${ref}:${local}`])).code !== 0) return false;
    return handoverCarried(git, { tree: expected || base, head: local, patch: checked.patch, files: checked.files, index: join(scratch, `carried-${Date.now()}.index`) });
  };

  /** The stage's hand-over directory laid on the branch as GitHub has it (handoverLay), the published hand-over on it. */
  box.handoverLay = async (published, { applied = false } = {}) => handoverLay(git, { tree: expected || base, published, applied, index: join(scratch, `handover-${Date.now()}.index`), against: expected ? branch : defaultBranch, protectedList });

  /** The hand-over the directory holds now (handoverBuild), as git's diff from the base it was laid on. */
  box.handoverBuild = async (laid, read) => handoverBuild(git, { base: laid, ...read, index: join(scratch, `handover-${Date.now()}.index`), protectedList });

  /** How many commits the default branch has that the Objective's branch (as GitHub has it) lacks. */
  box.behind = async () => (expected ? Number(await must(["rev-list", "--count", `${expected}..${base}`])) || 0 : 0);

  /**
   * The LFS objects the new commits point to, copied from the agent's store into the mirror's and checked by sha256.
   * `clash`: the oids two of those pointers give different sizes (an object has one size; the push refuses them).
   */
  const lfsMedia = async (head) => {
    const listed = await must(["rev-list", "--objects", head, "--not", ...[expected, base].filter(Boolean)]);
    const ids = [...new Set(listed.split("\n").map((l) => l.split(" ")[0]).filter((x) => SHA.test(x)))];
    if (!ids.length) return { objects: [], bytes: 0, clash: [] };
    const check = await git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${ids.join("\n")}\n` });
    const small = check.stdout.split("\n").map((l) => l.split(" ")).filter(([, t, s]) => t === "blob" && Number(s) < 1024).map(([id]) => id);
    const objects = new Map();
    const clash = new Set();
    for (const id of small) {
      const p = parsePointer((await git(["cat-file", "blob", id])).stdout);
      if (p && objects.has(p.oid) && objects.get(p.oid).size !== p.size) clash.add(p.oid);
      if (p) objects.set(p.oid, p);
    }
    return { objects: [...objects.values()], bytes: [...objects.values()].reduce((n, o) => n + o.size, 0), clash: [...clash] };
  };

  /**
   * The LFS media the branch's tip adds to the default branch (#991): the pointers among the blobs its tree adds or
   * changes against its merge base with `base`, each object once. What the local cap measures; a version the branch
   * itself replaced later is not in it, though it is among the objects its commits push (lfsMedia).
   */
  const lfsAdded = async (head) => {
    const mb = await git(["merge-base", base, head]);
    const from = (mb.code === 0 && mb.stdout.trim()) || base;
    // `--raw` lines: ":<old mode> <new mode> <old id> <new id> <status>\t<path>", the new blob's id fourth.
    const raw = await must(["diff-tree", "-r", "--no-renames", "--diff-filter=AMT", from, head]);
    const ids = [...new Set(raw.split("\n").filter(Boolean).map((l) => l.split("\t")[0].split(" ")[3]).filter(Boolean))];
    if (!ids.length) return { objects: [], bytes: 0 };
    const check = await git(["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { input: `${ids.join("\n")}\n` });
    const objects = new Map();
    for (const [id, t, size] of check.stdout.split("\n").map((l) => l.split(" "))) {
      if (t !== "blob" || !(Number(size) < 1024)) continue;
      const p = parsePointer((await git(["cat-file", "blob", id])).stdout);
      if (p) objects.set(p.oid, p);
    }
    return { objects: [...objects.values()], bytes: [...objects.values()].reduce((n, o) => n + o.size, 0) };
  };

  const copyObject = async (o, agentGitDir) => {
    const dir = join(mirror, "lfs", "objects", o.oid.slice(0, 2), o.oid.slice(2, 4));
    const dest = join(dir, o.oid);
    // Already here (downloaded or copied, its SHA-256 checked either way): it answers the pointer only at its size.
    if (existsSync(dest)) return statSync(dest).size === o.size;
    mkdirSync(dir, { recursive: true });
    const [cmd, args] = backend(agentEnv).sandbox.command(["cat", "--", join(agentGitDir, "lfs", "objects", o.oid.slice(0, 2), o.oid.slice(2, 4), o.oid)], agentEnv);
    const tmp = join(scratch, `${o.oid}.part`);
    const r = await pipeToFile(cmd, args, { env: agentEnv, file: tmp, cap: o.size + 1 });
    const d = r.code === 0 && !r.over ? digest(tmp) : null;
    if (!d || d.sha256 !== o.oid || d.size !== o.size) {
      rmSync(tmp, { force: true });
      return false;
    }
    renameSync(tmp, dest);
    return true;
  };

  // The fix-pass fence (logic.mjs fixScopeRefused): set when the first fix pass starts, widened by each later one.
  let fence = null;
  const names = async (range) => {
    const r = await git(["diff", "--no-renames", "--no-relative", "--name-only", "-z", ...range, "--"]);
    if (r.code !== 0) throw commandFailed("git diff in Pendulum's mirror failed", r);
    return r.stdout.split("\0").filter(Boolean);
  };

  /**
   * Fence what fix passes change from here on: the agent's head now is where the fence starts, and what the branch had
   * changed by then is in scope. `plan` (the plan as it stands) and `planFiles` (the files its `Files:` lines list,
   * overlap.mjs plannedFiles) count from the first call only, so a fix pass cannot widen a later one's scope by editing
   * the plan; `files` (the files of the review comments the pass answers, GitHub's `path`) widen it at each call. No
   * prose widens it: not the issue's, a decision's, the red's output or a comment's body. `toolchain` (what the `setup` and `install` commands refer to, logic.mjs
   * setupPaths) counts as toolchain: the files they name, the package.json scripts they run, and, when they may run a
   * file Pendulum cannot name, every file. Every later push is checked against it (box.outside). A fence that could not be set fails closed: every
   * later push is refused, never let through unchecked. `lead` (the failing checks' lead lines), `comments` (the review
   * comments the pass answers, [{path, line, body}]) and `decisions` (the maintainers' decisions, [{author, at, body}])
   * are this pass's, data for the fence check's question (fenceJudged): each call replaces them. They never widen the
   * scope themselves; only the fence check's yes lets a file they ask for go.
   */
  box.fence = async ({ plan = "", planFiles = [], files = [], lead = "", comments = [], decisions = [] } = {}) => {
    if (!fence) {
      const since = await take().catch(() => expected || base);
      try {
        fence = { since, prior: await names([`${base}...${since}`]), scoped: [...planFiles], plan, extra: toolchain.paths, named: toolchain.named ?? toolchain.paths, unknown: toolchain.unresolved, paths: toolchainPaths };
      } catch (e) {
        fence = { since, prior: [], scoped: [], plan: "", extra: toolchain.paths, named: toolchain.named ?? toolchain.paths, unknown: toolchain.unresolved, paths: toolchainPaths, broken: String(e?.message || e).slice(0, 160) };
        throw e;
      }
    }
    fence.scoped.push(...files);
    fence.scoped = fence.scoped.filter((f) => typeof f === "string" && f);
    fence.lead = typeof lead === "string" ? lead : "";
    fence.comments = Array.isArray(comments) ? comments : [];
    fence.decisions = Array.isArray(decisions) ? decisions.map((d) => ({ author: d?.author ?? null, at: d?.seen ?? d?.at ?? null, body: d?.body ?? "" })) : [];
  };
  box.fenced = () => !!fence;
  box.fenceStart = () => fence?.since ?? null;

  // A regular file's text at `rev` (`max` bytes at most: 64 KiB, membershipOnly's bound), null when `rev` has no `path`,
  // undefined when it cannot be read as that: a symlink, a directory, a larger file, a git failure.
  const settingsAt = async (rev, path, max = 64 * 1024) => {
    const ls = await git(["ls-tree", "-z", rev, "--", path]);
    if (ls.code !== 0) return undefined;
    if (!ls.stdout) return null;
    const m = /^(100644|100755) blob ([0-9a-f]+)\t/.exec(ls.stdout);
    if (!m || ls.stdout.split("\0").filter(Boolean).length !== 1) return undefined;
    const r = await git(["cat-file", "blob", m[2]], { maxBytes: max + 1 });
    return r.code === 0 && !r.truncated ? r.stdout : undefined;
  };

  // Each package.json entry `scripts` names ({pkg, name}, `pkg` `*` for any) that differs between `from` and `to` in
  // the changed `files`, as `<path> scripts.<name>` (logic.mjs scriptsChanged); a version that cannot be read changes
  // every name. `also`: a second base the entry must differ from too.
  const scriptsMoved = async (files, from, to, scripts, also = null) => {
    const hits = [];
    for (const p of files.filter((f) => f.split("/").at(-1) === "package.json")) {
      const names = [...new Set(scripts.filter((x) => x.pkg === p || x.pkg === "*").map((x) => x.name))];
      if (!names.length) continue;
      const [was, now, other] = await Promise.all([from, to, also].map((rev) => (rev ? settingsAt(rev, p, PACKAGE_JSON_MAX) : undefined)));
      const moved = scriptsChanged(was, now, names);
      const alsoMoved = also ? new Set(scriptsChanged(other, now, names)) : null;
      for (const n of moved) if (!alsoMoved || alsoMoved.has(n)) hits.push(`${p} scripts.${n}`);
    }
    return hits;
  };

  const commandNamedHas = (guards, f) => guards.some((g) => g.named.includes(f));
  // The setup guard's view of a commit (logic.mjs setupGuard `io`), from one listing of its tree.
  const treeIo = async (rev) => {
    const ls = await git(["ls-tree", "-r", "-z", "--full-tree", rev]);
    const entries = new Map();
    const dirs = new Set();
    if (ls.code === 0) {
      for (const line of ls.stdout.split("\0").filter(Boolean)) {
        const m = /^(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(line);
        if (!m) continue;
        entries.set(m[3], { mode: m[1], sha: m[2] });
        const parts = m[3].split("/");
        for (let k = 1; k < parts.length; k += 1) dirs.add(parts.slice(0, k).join("/"));
      }
    }
    const blob = async (sha) => {
      const r = await git(["cat-file", "blob", sha], { maxBytes: PACKAGE_JSON_MAX + 1 });
      return r.code === 0 && !r.truncated ? r.stdout : undefined;
    };
    return {
      ...setupContext,
      read: async (p) => {
        if (ls.code !== 0) return undefined;
        const e = entries.get(p);
        if (!e) return null;
        return e.mode === "100644" || e.mode === "100755" ? blob(e.sha) : undefined;
      },
      exists: (p) => ls.code !== 0 || entries.has(p) || dirs.has(p),
      list: (name) => [...entries.keys()].filter((p) => p.split("/").at(-1) === name),
      link: async (p) => (entries.get(p)?.mode === "120000" ? blob(entries.get(p).sha) : null),
    };
  };

  /** What the setup command runs (logic.mjs setupGuard), read on the default branch as Pendulum fetched it; null with no setup. */
  let guardAtBase = null;
  box.setupFiles = async () => {
    if (!setup) return null;
    guardAtBase ??= setupGuard(setup, await treeIo(base));
    return guardAtBase;
  };

  /**
   * The toolchain files changed since the fence started, on the branch, that its scope does not reach and the fence
   * check did not let go (fenceJudged), and the package.json scripts of the `setup` and `install` commands it changed
   * ([] unfenced). What the fence check said of them is box.fenceVerdict().
   */
  box.outside = async ({ head = null } = {}) => {
    verdict = { judged: [], told: [], undecided: [], cause: null, limited: null };
    if (!fence) return [];
    if (fence.broken) throw new Error(fence.broken);
    const h = head || (await take());
    const since = await names([fence.since, h]);
    if (!since.length) return [];
    // Only the branch's own changes: a file the default branch changed and the branch took in a rebase is not the pass's.
    const own = new Set(await names([`${base}...${h}`]));
    const mine = since.filter((f) => own.has(f));
    const moved = await scriptsMoved(mine, fence.since, h, toolchain.scripts ?? []);
    return fenceJudged([...(await outsideFiles(mine, h)), ...moved], h);
  };

  // The fence check's verdicts in this stage: a yes by file, diff and what the question was given (the failure lines, the
  // comments, the plan), so another red or comment asks again; a no by file and diff, so the same change is not asked
  // again; and how many noes each file had (after two, a new change to it is not asked about). What it said in the last
  // reading of the fence: {judged: ["<path>: <why>"] (Pendulum's record), told: [...] (the same for the worker, without
  // the model's confidence), undecided: [paths], cause, limited, checks: whether a fence check can judge at all (a
  // decider is on), so the refusal says how the owner's first answer allows it (logic.mjs fixScopeReason)}.
  const allowed = new Set();
  const denied = new Map();
  const denials = new Map();
  let verdict = { judged: [], told: [], undecided: [], cause: null, limited: null };
  const fenceChecks = () => !!box.fenceCheck?.judge && !box.fenceCheck.off;
  box.fenceVerdict = () => ({ ...verdict, checks: fenceChecks() });
  const hashOf = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  // A path's entry at `rev` as git's literal pathspec reads it: its mode, null when `rev` has no such path.
  const modeAt = async (rev, path) => {
    const r = await git(["--literal-pathspecs", "ls-tree", "-z", rev, "--", path]);
    if (r.code !== 0) return undefined;
    const lines = r.stdout.split("\0").filter(Boolean);
    if (!lines.length) return null;
    const m = /^(\d+) \w+ [0-9a-f]+\t(.*)$/s.exec(lines[0]);
    return lines.length === 1 && m && m[2] === path ? m[1] : undefined;
  };
  const regular = (mode) => mode === "100644" || mode === "100755";
  /**
   * `refused` (fixScopeRefused's) less the files the fence check (box.fenceCheck) judges part of the fix: only those
   * logic.mjs fenceDecidable allows (a lockfile; never a protected path, or what setup or install names or runs, as the
   * setup guard reads it on the default branch), FENCE_MAX_PATHS at most, each a regular file both where the fence
   * starts and at the head (one the pass created or deleted is not judged), by
   * the pass's textual diff to it from where the fence starts, given in full. A diff over FENCE_DIFF_MAX, a binary or
   * empty one, or one that cannot be read is not judged. No check, and anything but its yes, keeps the file refused. The
   * stage harness's usage limit stops the asking.
   */
  const fenceJudged = async (refused, h) => {
    const check = box.fenceCheck;
    if (!refused.length || !check?.judge || check.off) return refused;
    const guard = await box.setupFiles().catch(() => undefined);
    // A setup whose guard cannot be read: nothing is judged.
    if (guard === undefined) return refused;
    const ctx = { extra: fence.extra, unknown: fence.unknown, protectedList, guarded: guard?.files ?? [], paths: fence.paths };
    const decidable = refused.filter((p) => fenceDecidable(p, ctx));
    for (const path of decidable.slice(FENCE_MAX_PATHS)) verdict.judged.push(`${path}: not judged (over the cap of ${FENCE_MAX_PATHS} files)`);
    const goes = new Set();
    const not = (path, why) => {
      verdict.judged.push(`${path}: not judged (${why})`);
      verdict.told.push(`${path}: not judged (${why})`);
    };
    for (const path of decidable.slice(0, FENCE_MAX_PATHS)) {
      const modes = await Promise.all([fence.since, h].map((rev) => modeAt(rev, path)));
      // A lockfile the pass created or deleted can change which install `install: auto` runs: never judged.
      if (modes.some((m) => m === null)) {
        not(path, "created or deleted by the pass");
        continue;
      }
      if (!modes.every(regular)) {
        not(path, "not a regular file");
        continue;
      }
      const r = await git(["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", fence.since, h, "--", path], { maxBytes: FENCE_DIFF_MAX });
      if (r.code !== 0 && !r.truncated) {
        not(path, "its change could not be read");
        continue;
      }
      if (r.truncated) {
        not(path, `a change over ${FENCE_DIFF_MAX / 1024} KiB`);
        continue;
      }
      if (!/^@@ /m.test(r.stdout) || /^(Binary files |GIT binary patch)/m.test(r.stdout)) {
        not(path, "no textual change to read");
        continue;
      }
      const change = hashOf(path, r.stdout);
      const asked = hashOf(path, r.stdout, fence.lead, fence.comments, fence.decisions, fence.plan);
      let v = denied.get(change) ?? (allowed.has(asked) ? { allow: true, why: `${path}: judged part of the fix before`, told: "" } : null);
      if (!v && (denials.get(path) ?? 0) >= 2) {
        not(path, "judged twice already in this stage");
        continue;
      }
      if (!v) {
        v = await check.judge({ path, diff: r.stdout, lead: fence.lead, comments: fence.comments, decisions: fence.decisions, plan: fence.plan });
        if (v.allow) allowed.add(asked);
        else if (!v.undecided) {
          denied.set(change, v);
          denials.set(path, (denials.get(path) ?? 0) + 1);
        }
      }
      if (v.allow) {
        goes.add(path);
        log(`fence check: ${v.why}; it goes`);
        continue;
      }
      verdict.judged.push(v.why);
      verdict.told.push(v.told || v.why);
      if (v.undecided) {
        verdict.undecided.push(path);
        verdict.cause = verdict.cause === "pendulum" || v.cause === "pendulum" ? "pendulum" : v.cause;
      }
      if (v.limited) {
        verdict.limited = v.limited;
        break;
      }
    }
    return refused.filter((p) => !goes.has(p));
  };
  /** The Block's cause for `out`, still refused: the fence check's (`pendulum`, `outage`) when it gave no answer on every one of them, else null (the work's). */
  const undecidedCause = (out) => (verdict.cause && out.length && out.every((p) => verdict.undecided.includes(p)) ? verdict.cause : null);
  box.fenceCause = undecidedCause;
  /** box.outside's toolchain files among `mine`, the branch's own changes since the fence started, to the head `h`. */
  const outsideFiles = async (mine, h) => {
    let refused = fixScopeRefused(mine, fence);
    // A refused pnpm-workspace.yaml whose change touches only its `packages` list, from where the fence starts to the
    // head (logic.mjs membershipOnly): workspace membership, not toolchain. A version that cannot be read is not.
    const membership = [];
    for (const p of refused.filter(settingsFile)) {
      const [was, now] = await Promise.all([fence.since, h].map((rev) => settingsAt(rev, p)));
      if (was !== undefined && now !== undefined && membershipOnly(was, now)) membership.push(p);
    }
    if (membership.length) refused = fixScopeRefused(mine, { ...fence, membership });
    // A refused lockfile at a workspace root: in scope when a member manifest is (logic.mjs workspaceDeclarations). The
    // declarations are read as they stood where the fence starts, so a pass cannot widen its own scope by editing them.
    const dirs = workspaceLockDirs(refused);
    if (!dirs.length) return refused;
    const read = async (path) => {
      const r = await git(["cat-file", "blob", `${fence.since}:${path}`]);
      return r.code === 0 ? r.stdout : null;
    };
    const workspaces = [];
    for (const dir of dirs) workspaces.push(...workspaceDeclarations(dir, Object.fromEntries(await Promise.all(WORKSPACE_FILES.map(async (f) => [f, await read(`${dir}${f}`)])))));
    return workspaces.length ? fixScopeRefused(mine, { ...fence, membership, workspaces }) : refused;
  };

  /**
   * Push the agent's HEAD to pendulum/<issue>. True when GitHub's head is now that commit (or already was); false with
   * box.error set, and the outbox refuses every later push.
   */
  box.push = async ({ sha = null } = {}) => {
    // A stopped stage pushes nothing more (stop.mjs holdIfStopped), nor one whose Objective was stopped or restarted
    // since its watch last read it (`box.beforePush`, the stage's last read of its issue).
    await holdIfStopped();
    await box.beforePush?.();
    if (box.failed) return false;
    // What this push did, never an earlier one's: Pendulum's merge, a conflict, whether the checkout took it.
    box.merged = null;
    box.conflict = null;
    box.synced = true;
    box.lfsWarning = "";
    // GitHub's head before this push: what a move onto the default branch is read against (movedOnto).
    const before = expected;
    let head;
    try {
      // `sha`: a commit Pendulum made in the mirror itself (its own rebase); else the agent's HEAD, as a bundle.
      if (sha) {
        await must(["update-ref", "refs/heads/incoming", sha]);
        await must(["symbolic-ref", "HEAD", "refs/heads/incoming"]);
        head = sha;
      } else head = await take();
    } catch (e) {
      return refuse(e.message);
    }
    // The agent's own head, before anything Pendulum merges into it.
    const agentHead = head;
    const onto = sha ? null : await onUnsynced(head).catch(() => null);
    if (onto) {
      head = onto;
      await must(["update-ref", "refs/heads/incoming", head]);
      await must(["symbolic-ref", "HEAD", "refs/heads/incoming"]);
    }
    box.head = head;
    // #1206: only Pendulum rewrites the branch's history (its own update, pushed as `sha`); an agent's head in a sandboxed
    // checkout that does not contain the branch as Pendulum last pushed it (a rebase, amend, reset or squash of its own,
    // finished or not) is refused, and the branch on GitHub stays as it is.
    if (!sha && sandboxed && expected && head !== expected && (await git(["merge-base", "--is-ancestor", expected, head])).code !== 0) return refuse(`the checkout's head ${head.slice(0, 7)} does not contain ${branch} as Pendulum last pushed it (${expected.slice(0, 7)}): its history was rewritten in the checkout, which only Pendulum does; nothing was pushed`);
    if (head === expected) {
      // Nothing new beyond Pendulum's unsynced merge: the checkout is offered it again.
      if (onto) await sync(head, agentHead);
      return true;
    }
    // A new branch with no commits of its own (a Question, nothing to change, a harness that stopped early): nothing goes
    // out, so the run reads as one that left no commits; never a branch that is only some older default-branch commit.
    if (!expected && (await git(["merge-base", "--is-ancestor", head, base])).code === 0) return true;
    // Pendulum's merge of a default branch that changed a workflow file (catchUp). A new branch that conflicts with it is
    // not pushed: the caller hands the conflict to the harness (the conflict prompt) and pushes again; a second conflict
    // is refused. An existing branch goes as it is, and its PR's conflict takes the send-back path.
    const caught = await catchUp(head).catch(() => ({ head }));
    // The default branch moved and the checkout cannot take Pendulum's merge: the harness merges or rebases onto it
    // itself (the conflict pass), so its media is in the checkout's store first.
    if (caught.conflict) box.lfsWarning = (await box.lfsHandOver(null).catch(() => ({ warning: "Git LFS objects could not be handed to the checkout" }))).warning;
    if (caught.conflict && !expected) {
      const why = `${branch} conflicts with ${defaultBranch}, which changed ${caught.conflict.paths.join(", ")} since the branch's base; GitHub refuses a branch carrying an older workflow file from this token, so it was not pushed`;
      if (conflicts > 0) return refuse(why);
      conflicts += 1;
      box.conflict = caught.conflict;
      box.error = why;
      return false;
    }
    head = caught.head;
    box.head = head;
    box.merged = caught.merged || null;
    if (caught.merged) {
      await must(["update-ref", "refs/heads/incoming", head]);
      await must(["symbolic-ref", "HEAD", "refs/heads/incoming"]);
    }
    const files = await stageChanges(mirror, start, gitEnv()).catch((e) => e);
    if (files instanceof Error) return refuse(`the branch's changes could not be read: ${files.message.slice(0, 160)}`);
    const hits = protectedTouched(files, protectedList);
    if (hits.length) return refuse(protectedReason(hits), { kind: "protected" });
    // What the setup command runs (logic.mjs setupGuard), read where the branch left the default branch and on the
    // default branch now, is as protected as the files it names: this stage's own change to any of it is refused, and a
    // package.json script only when it differs both from the stage's start and from where the branch left (so a script
    // the default branch or a person changed is not the stage's). A setup whose runs cannot all be named refuses the push.
    if (setup && files.length) {
      const mb = await git(["merge-base", base, head]);
      const fork = mb.code === 0 ? mb.stdout.trim() : null;
      const at = new Map();
      for (const rev of new Set([fork, base, start].filter(Boolean))) at.set(rev, await setupGuard(setup, await treeIo(rev)));
      const guards = [...at.values()];
      // What cannot be named where the branch left counts only while it still cannot at the stage's start: a script the
      // default branch has fixed since (taken in by a catch-up merge) no longer refuses the push.
      const still = new Set(at.get(start)?.unresolved ?? []);
      const unresolved = [...new Set([...(at.get(base)?.unresolved ?? []), ...(fork ? at.get(fork).unresolved.filter((u) => fork === start || still.has(u)) : [])])];
      if (unresolved.length) return refuse(setupGuardReason([], unresolved), { kind: "protected" });
      // Every guarded path with the pushed tree's symlinks followed too: a link the branch made along it leads elsewhere.
      const covered = [...new Set(guards.flatMap((g) => g.files))];
      const linked = await guardLinks(covered, await treeIo(head));
      if (linked.unresolved.length) return refuse(setupGuardReason([], linked.unresolved), { kind: "protected" });
      covered.push(...linked.paths);
      // A change to pnpm-workspace.yaml's packages list alone stays the branch's (logic.mjs membershipOnly), though a
      // package manager setup runs reads it; the setup command naming the file itself keeps it whole.
      const membersOnly = async (f) => settingsFile(f) && !commandNamedHas(guards, f) && membershipOnly(await settingsAt(start, f), await settingsAt(head, f));
      const touched = [];
      for (const f of files) if (covered.some((p) => guardCovers(p, f)) && !(await membersOnly(f))) touched.push(f);
      const moved = await scriptsMoved(files, start, head, guards.flatMap((g) => g.scripts), fork);
      if (touched.length || moved.length) return refuse(setupGuardReason([...touched, ...moved]), { kind: "protected" });
    }
    // A worker secret's value (inputs.mjs holdSecrets) in any commit going out, its change or its message: nothing is pushed.
    const leak = await secretScan(git, `${base}..${head}`);
    if (leak) return refuse(leak);
    const outside = await box.outside({ head }).catch((e) => e);
    if (outside instanceof Error) return refuse(`the fix pass's changes could not be read: ${outside.message.slice(0, 160)}`);
    // The stage harness's usage limit stopped the fence check's questions: nothing goes out, and the stage ends on it as a
    // pass meeting the limit does (paused locally until the reset), never as a refusal of the work.
    if (verdict.limited) {
      const why = `the fence check met ${verdict.limited.harness}'s usage limit; nothing of the fix pass was pushed, and it is checked again after the reset`;
      refuse(why);
      log(why);
      throw new UsageLimitReached(verdict.limited, { since: Date.now(), label: "fence check" });
    }
    // A refusal that stands only because the fence check gave no answer on every file still refused is Pendulum's (or its
    // vendor's outage), not the work's.
    if (outside.length) return refuse(fixScopeReason(outside, toolchain.unresolved, verdict.judged, { checks: fenceChecks() }), { kind: "fix-scope", cause: undecidedCause(outside) });
    const plain = await plainLfsBlobs(mirror, base, { source: "HEAD", env: gitEnv() }).catch(() => []);
    if (plain.length) return refuse(`committed as plain git blobs though .gitattributes routes them to Git LFS: ${plain.slice(0, 5).join(", ")}`, { lfs: true });
    const media = await lfsMedia(head);
    if (media.clash.length) return refuse(`Git LFS pointers that give one object different sizes: ${media.clash.slice(0, 5).map((o) => o.slice(0, 12)).join(", ")}`, { lfs: true });
    if (media.objects.length) {
      // The cap is on what the branch adds to the default branch, not every version its commits carry (#991).
      const added = local ? await lfsAdded(head) : null;
      if (added && added.bytes > localMediaCapMb() * 1024 * 1024) return refuse(`the branch's Git LFS media is ${(added.bytes / 1024 / 1024).toFixed(1)} MB (${added.objects.length} object(s)), over the local limit of ${localMediaCapMb()} MB (PENDULUM_LOCAL_MEDIA_MAX_MB)`, { lfs: true });
      if (!(await lfsVersion())) return refuse("the branch carries Git LFS media and git-lfs is not installed here", { lfs: true });
      const gd = (await exec(...agent(["rev-parse", "--absolute-git-dir"]), { env: agentGitEnv })).stdout.trim();
      const bad = [];
      for (const o of media.objects) if (!(await copyObject(o, gd))) bad.push(o.oid.slice(0, 12));
      if (bad.length) return refuse(`Git LFS objects missing from the checkout's store, or not matching their pointers: ${bad.slice(0, 5).join(", ")}`, { lfs: true });
      const pin = lfsPinArgs(remote);
      if (!pin.length) return refuse("the remote has no https Git LFS endpoint to pin the media upload to", { lfs: true });
      for (let k = 0; k < media.objects.length; k += 100) {
        // An upload of objects GitHub already holds sends nothing, so a batch goes again whole.
        const batch = media.objects.slice(k, k + 100);
        const up = await net("lfs push", [...pin, "lfs", "push", "--object-id", "origin", ...batch.map((o) => o.oid)]);
        if (up.code !== 0) {
          // The cause from GitHub's Git LFS batch API, asked for the same upload: its status and object codes
          // (lfsQuotaOf), else the decision model on its message (lfsCheck): lfsRefusal. A refusal of the API's own stays a
          // Git LFS one (`lfs`) whatever the judgement. What git-lfs printed (which can name a path on this machine) is
          // never read, and goes to the log alone.
          const why = await lfsRefusal(await lfsBatch(lfsEndpoint(remote), token(), batch), box.lfsCheck?.judge);
          return refuse(why.refused ? `Git LFS refused the upload${why.quota ? " (quota or storage)" : ""}${why.said}` : commandFailed("Git LFS upload failed", { code: up.code, stderr: `${up.stdout}\n${up.stderr}` }).message, { lfs: why.refused, kind: why.quota ? "lfs-quota" : "" });
        }
      }
    }
    const lease = `--force-with-lease=refs/heads/${branch}:${expected}`;
    // A push whose answer was lost may have landed: GitHub's head being this commit says so, and it is not sent again
    // (the lease would refuse it as stale). One its porcelain line reports done (exit non-zero for a later step) is read back.
    const r = await net("push", ["push", "--no-verify", "--porcelain", lease, "origin", `refs/heads/incoming:refs/heads/${branch}`], { ref: `refs/heads/${branch}`, landed: async () => (await serverHead(branch)) === head });
    // A retry the lease refused because an earlier try landed meanwhile: GitHub's head is the checked one, so it is pushed.
    const done = String(r.stdout).split("\n").some((l) => /^[ +*=-]\t/.test(l) && l.split("\t")[1]?.endsWith(`:refs/heads/${branch}`)) || (r.code !== 0 && (await serverHead(branch).catch(() => "")) === head);
    if (r.code !== 0 && !done) {
      const out = String(`${r.stdout}\n${r.stderr}`).split("\n");
      // GitHub's own text goes to the log here, on every stage's path (refusedPushLog): the Blocked reason is Pendulum's
      // fixed text and codes (pushRefusal), which points at this line.
      log(refusedPushLog(branch, r));
      // A refusal the retries did not pass (GitHub's [remote rejected] or [remote failure], whatever its reason, or no
      // answer at all): one probe of GitHub decides. No answer is its outage, not a refusal: the stage ends on it as on a
      // GitHub API failure past the client's retries (github.mjs outlasted), paused locally, and Blocks only past the
      // outage bounds (network.mjs). An answer means the refusal stands.
      const down = pushOutage(r, `refs/heads/${branch}`, remoteOrigin ? await unreachableNow([remoteOrigin]) : null);
      if (down) throw Object.assign(new Error(`git push of refs/heads/${branch}: this machine could not reach ${new URL(down.origin).host} (${down.code}) after every try`), { offline: true, origin: down.origin, code: down.code, since: r.failingSince ?? OUTAGE.now(), endpoint: "git push" });
      // GitHub's refusal of a branch that itself changes workflow files, by a minted token without the workflows
      // permission (workflowScopeRefused: the ref's porcelain status, git's merge-base diff, the token's known
      // permissions; never GitHub's reason): named with its cause, in Pendulum's own words. Anything else is a plain refusal.
      const own = await workflowOwn(head).catch(() => []);
      if (workflowScopeRefused({ out, branch, own, permissions: token.permissions?.() ?? null })) return refuse(workflowScopeReason({ branch, own }));
      return refuse(pushRefusal({ branch, out, code: r.code, where: logName() }));
    }
    // GitHub's head must now be exactly the commit Pendulum checked. Its reads lag a push at times: five reads over about
    // 30 s (each ls-remote retried on its own network failures); past the stage's real end, still the first three.
    let now = "";
    for (let i = 0; i < 5; i += 1) {
      now = await serverHead(branch).catch(() => "");
      const wait = RETRY.baseMs * 2 ** i;
      if (now === head || i === 4 || (i >= 2 && RETRY.now() + wait > stageEnd())) break;
      await RETRY.sleep(wait);
    }
    if (now !== head) return refuse(`after the push GitHub's ${branch} is ${now.slice(0, 7) || "missing"}, not the checked ${head.slice(0, 7)}`);
    expected = head;
    // A conflict pass kept aside by an earlier Block (setAside) is superseded by what went out.
    await dropAside();
    if (caught.merged) catchUps.add(head);
    await git(["update-ref", `refs/remotes/origin/${branch}`, head]);
    // The agent's checkout takes Pendulum's merge, so its next commits build on it (sync). A push of a commit Pendulum
    // made (`sha`, its rebase) leaves the checkout to the caller, which re-points it.
    if ((caught.merged || onto) && !sha) await sync(head, agentHead);
    else unsynced = null;
    // A push that moved the branch onto the default branch (#1127): the stage records it (`box.onMoved`), whoever made the
    // move: Pendulum's rebase in the mirror (`sha`), its catch-up merge, or the pass's own rebase or merge.
    if (before && box.onMoved) {
      const move = await movedOnto(before, head, caught.tip || base).catch(() => null);
      if (move) await Promise.resolve(box.onMoved({ ...move, how: sha ? "rebase" : caught.merged ? "merge" : "pass" })).catch((e) => log(`the branch's move onto ${defaultBranch} was not recorded: ${String(e?.message || e).slice(0, 120)}`));
    }
    return true;
  };

  /**
   * Whether the push from `from` to `to` moved the branch onto the default branch: the newest default-branch commit each
   * holds (its merge base with `tip`, GitHub's default head as catchUp read it at this push, else the one Pendulum last
   * fetched) is a later one after it. `{from, to, onto}` (`onto` that commit), or null for a push that left the branch
   * where it forked.
   */
  const movedOnto = async (from, to, tip) => {
    const forkOf = async (rev) => {
      const r = await git(["merge-base", rev, tip]);
      return r.code === 0 ? r.stdout.trim() : null;
    };
    const [was, now] = [await forkOf(from), await forkOf(to)];
    if (!was || !now || was === now) return null;
    return (await git(["merge-base", "--is-ancestor", was, now])).code === 0 ? { from, to, onto: now } : null;
  };

  /** Whether `sha` is a catch-up merge (catchUp) this outbox made and pushed: Pendulum's own commit, never the agent's. */
  box.caughtUp = (sha) => catchUps.has(sha);

  /** The branch as pushed: its commits beyond the default branch and the paths this stage changed (protected check). */
  box.delta = async () => {
    const head = expected || base;
    const count = Number((await git(["rev-list", "--count", `${base}..${head}`])).stdout.trim()) || 0;
    await git(["update-ref", "refs/heads/incoming", head]);
    await git(["symbolic-ref", "HEAD", "refs/heads/incoming"]);
    return { count, files: await stageChanges(mirror, start, gitEnv()).catch(() => []), head };
  };

  /**
   * The whole branch as it stands, beyond what this stage checked: `files` the paths its PR changes (base...head, as
   * GitHub's PR diff reads them), and `foreign` the commits on base..start (the head GitHub had before this stage ran)
   * that `vouched` (a head Pendulum recorded pushing there) does not hold: commits someone else pushed onto the branch,
   * which no Pendulum check saw. -1 when `vouched` is not on the branch (it was rewritten since). A new branch has none.
   */
  box.whole = async (vouched = "") => {
    const head = expected || base;
    const files = await names([`${base}...${head}`]);
    if (start === base) return { files, foreign: 0 };
    const nots = [base];
    if (vouched) {
      if (!SHA.test(vouched) || (await git(["merge-base", "--is-ancestor", vouched, start])).code !== 0) return { files, foreign: -1 };
      nots.push(vouched);
    }
    return { files, foreign: Number(await must(["rev-list", "--count", start, "--not", ...nots])) || 0 };
  };

  /** A clean tree of the default branch as GitHub has it, in Pendulum's own temp directory: where `setup` runs on Actions. */
  box.defaultTree = async () => {
    const dir = join(scratch, "default-tree");
    if (!existsSync(dir)) await must(["worktree", "add", "-q", "--detach", dir, base]);
    return dir;
  };

  box.close = () => {
    rmSync(mirror, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  };
  return box;
}

/**
 * `theirs`' change since `from` replayed onto `onto` (git merge-tree --merge-base, git 2.40 or later), with `git` a
 * mirror's git: {tree, clean, conflicts, stages} (`conflicts` the paths git could not merge, whose entries in `tree` are
 * git's conflict form, not a resolution; `stages` each one's index entries, path to {1: base, 2: onto's, 3: theirs'}
 * as `<mode> <blob id>`, a side that has no such file left out), or {code} with git's exit code when it could not run
 * (exit 1 is a conflict).
 */
export async function replay(git, { from, onto, theirs }) {
  const r = await git(["merge-tree", "--write-tree", "--no-messages", "-z", `--merge-base=${from}`, onto, theirs]);
  const [tree, ...entries] = String(r.stdout ?? "").split("\0");
  if ((r.code !== 0 && r.code !== 1) || !SHA.test(tree)) return { code: r.code };
  // Each conflicted entry is `<mode> <object> <stage>\t<path>`.
  const stages = new Map();
  for (const e of entries) {
    const m = /^(\d+) ([0-9a-f]+) ([123])\t(.+)$/s.exec(e);
    if (m) stages.set(m[4], { ...stages.get(m[4]), [m[3]]: `${m[1]} ${m[2]}` });
  }
  return { tree, clean: r.code === 0, conflicts: [...stages.keys()], stages };
}

/**
 * The tree a clean merge of `ours` and `theirs` has, computed by Pendulum in a scratch mirror (git merge-tree, no
 * worktree, no hooks), or null when they conflict or cannot be read. An update-branch head is accepted only when its
 * tree is exactly this: GitHub's own merge, with nothing edited in.
 */
export async function mergeTree({ remote, token = () => null, ours, theirs, base = tmpdir() }) {
  const dir = mkdtempSync(join(base, "merge-tree-"));
  const env = () => addConfig({ PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", LANG: "C", ...gitProxyEnv(process.env, remote), ...credentialEnv(token()) }, [["core.hooksPath", "/dev/null"]]);
  const git = (args) => exec("git", ["-C", dir, ...args], { env: env() });
  try {
    if ((await git(["init", "-q", "--bare"])).code !== 0) return null;
    await git(["config", "remote.origin.url", remote]);
    // Commits by id (GitHub serves any reachable one); blobs as the merge needs them.
    if ((await git(["fetch", "-q", "--no-tags", "--filter=blob:none", "origin", ours, theirs])).code !== 0) return null;
    const r = await git(["merge-tree", "--write-tree", ours, theirs]);
    return r.code === 0 ? r.stdout.split("\n")[0].trim() || null : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A trial merge that could not be computed; `missing` the commits `remote` did not serve (none: something else failed). */
export class TrialUnread extends Error {
  constructor(message, missing = []) {
    super(message);
    this.missing = missing;
  }
}

/**
 * Trial merges of two PR heads against the default branch, in one scratch mirror kept for its caller's lifetime (git
 * merge-tree, no worktree, no hooks): the default branch (`remote`'s HEAD) is fetched once, each head by id once, blobs
 * as the merges need them. `conflicts(a, b)` resolves to `{conflict, files, main}`: whether the two would conflict once
 * one of them has merged into the default branch `main`, and the paths (sorted; none when git names none). When both
 * heads merge cleanly into `main`, that is exact: the two merged trees are merged with `main` as their base. When one
 * does not (it conflicts with `main` and will be rebased whatever its siblings do), the two heads' own changes (each
 * since its merge base with `main`) are merged on one base: one head's base, the other's changes made again there (its
 * own lines winning over `main`'s changes between the two bases), so a head on an old base does not conflict with a
 * sibling over a change of `main`'s, and git's merge follows renames and line regions on both sides. When neither's
 * changes can be made on the other's base (a file deleted or renamed against a change), whether they clash cannot be
 * told: it is a conflict, naming those files. Rejects with
 * TrialUnread when a commit cannot be had or git cannot merge them. `close()` removes the mirror.
 */
export function trialMerges({ remote, token = () => null, base = tmpdir() }) {
  let dir = null;
  let ready = null;
  let main = null;
  const fetched = new Set();
  const memo = new Map();
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  };
  // commit-tree writes the trial merges' commits: a fixed identity and time, so the same inputs make the same commit.
  const who = { GIT_AUTHOR_NAME: "pendulum", GIT_AUTHOR_EMAIL: "pendulum@localhost", GIT_COMMITTER_NAME: "pendulum", GIT_COMMITTER_EMAIL: "pendulum@localhost", GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000" };
  const env = () => addConfig({ PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", LANG: "C", ...gitProxyEnv(process.env, remote), ...who, ...credentialEnv(token()) }, [["core.hooksPath", "/dev/null"]]);
  const git = (args) => exec("git", ["-C", dir, ...args], { env: env() });
  const must = async (args, what) => {
    const r = await git(args);
    if (r.code !== 0) throw new TrialUnread(`${what} (git exit ${r.code})`);
    return r.stdout.trim();
  };
  const fetch = (refs) => git(["fetch", "-q", "--no-tags", "--filter=blob:none", "origin", ...refs]);
  const open = () =>
    (ready ??= (async () => {
      dir = mkdtempSync(join(base, "trial-merge-"));
      await must(["init", "-q", "--bare"], "the trial-merge mirror could not be made");
      await must(["config", "remote.origin.url", remote], "the trial-merge mirror could not be made");
      if ((await fetch(["HEAD"])).code !== 0) throw new TrialUnread("the default branch could not be fetched");
      main = await must(["rev-parse", "FETCH_HEAD"], "the default branch could not be read");
    })());
  const have = async (shas) => {
    const missing = [...new Set(shas)].filter((s) => !fetched.has(s));
    if (!missing.length) return;
    if ((await fetch(missing)).code !== 0) {
      // Which of them the server does not have: each alone.
      const lost = [];
      for (const s of missing) if ((await fetch([s])).code !== 0) lost.push(s);
      for (const s of missing.filter((x) => !lost.includes(x))) fetched.add(s);
      // Each fetched alone: the batch's failure was the batch's, and the merge goes on.
      if (lost.length) throw new TrialUnread(`${lost.map((s) => s.slice(0, 7)).join(", ")} could not be fetched`, lost);
      return;
    }
    for (const s of missing) fetched.add(s);
  };
  // git merge-tree: {code, files}; exit 0 clean, 1 conflicted, any other unread.
  const mergeTree = async (args, what) => {
    const r = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ...args]);
    if (r.code !== 0 && r.code !== 1) throw new TrialUnread(`git merge-tree could not merge ${what} (exit ${r.code})`);
    const parts = r.stdout.split("\0");
    return { code: r.code, tree: parts[0].trim(), files: [...new Set(parts.slice(1).filter(Boolean))].sort() };
  };
  // A head merged into main: the merge commit, or null when it conflicts with main.
  const onMain = (h) =>
    once(`on:${h}`, async () => {
      const m = await mergeTree([main, h], `${h.slice(0, 7)} into the default branch`);
      return m.code === 0 ? must(["commit-tree", m.tree, "-p", main, "-p", h, "-m", "trial"], "a trial merge could not be written") : null;
    });
  // A head's merge base with main: where its own changes start.
  const baseOf = (h) => once(`base:${h}`, () => must(["merge-base", main, h], `${h.slice(0, 7)} has no history in common with the default branch`));
  // Head `h`'s own changes (since `from`) made again on `onto`, its own lines winning where `onto` changed the same ones
  // (-X theirs): {commit}, or {files} when they cannot be made there (a file one side deleted or renamed that the other
  // changed, which no side's lines settle).
  const replay = (h, from, onto) =>
    once(`replay:${h}:${onto}`, async () => {
      if (from === onto) return { commit: h };
      const m = await mergeTree(["-X", "theirs", `--merge-base=${from}`, onto, h], `${h.slice(0, 7)}'s changes onto ${onto.slice(0, 7)}`);
      return m.code === 0 ? { commit: await must(["commit-tree", m.tree, "-p", onto, "-m", "trial"], "a trial merge could not be written") } : { files: m.files };
    });
  return {
    /** The default branch's head this mirror judges against (fetched at the first call). */
    async main() {
      await open();
      return main;
    },
    async conflicts(a, b) {
      await open();
      await have([a, b]);
      const [ma, mb] = [await onMain(a), await onMain(b)];
      if (ma && mb) {
        const m = await mergeTree([`--merge-base=${main}`, ma, mb], `${a.slice(0, 7)} and ${b.slice(0, 7)} on the default branch`);
        return { conflict: m.code === 1, files: m.files, main };
      }
      // One conflicts with main: its own changes and the other's, on one base. Each base in turn: the other head's own
      // changes made again there; a head on that base already stays as it is. git's merge finds renames on either side.
      const [ba, bb] = [await baseOf(a), await baseOf(b)];
      const unmade = new Set();
      for (const [x, bx, y, by] of [[a, ba, b, bb], [b, bb, a, ba]]) {
        const y2 = await replay(y, by, bx);
        if (!y2.commit) {
          for (const f of y2.files) unmade.add(f);
          continue;
        }
        const m = await mergeTree([`--merge-base=${bx}`, x, y2.commit], `${a.slice(0, 7)} and ${b.slice(0, 7)}'s own changes`);
        return { conflict: m.code === 1, files: m.files, main };
      }
      // Neither's changes can be made on the other's base (a delete or a rename against a change, both ways): whether
      // they clash cannot be told, so it is a conflict (a bounded wait), naming the files that could not be carried over.
      return { conflict: true, files: [...unmade].sort(), main };
    },
    close() {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
      ready = null;
      main = null;
      fetched.clear();
      memo.clear();
    },
  };
}

/**
 * A scratch bare repository for a diff Pendulum makes outside a stage's mirror (local mode's post-review): it reads the
 * object store `objects` (a clone's, as an alternate: none of that clone's config, hooks or refs is used, and no git
 * runs there) and fetches a commit it lacks from `remote` by id, as the mirror does. Returns {git, close}.
 */
export async function scratchHistory({ remote, token = () => null, objects = null, base = tmpdir() }) {
  const dir = mkdtempSync(join(base, "history-"));
  const env = () => noReplace(addConfig({ PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", LANG: "C", ...gitProxyEnv(process.env, remote), ...credentialEnv(token()) }, [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["core.alternateRefsCommand", "true"]]));
  const git = (args, opts = {}) => exec("git", ["-C", dir, ...args], { env: env(), maxBytes: 64 * 1024 * 1024, ...opts });
  const close = () => rmSync(dir, { recursive: true, force: true });
  if ((await git(["init", "-q", "--bare"])).code !== 0 || (await git(["config", "remote.origin.url", remote])).code !== 0) {
    close();
    throw new Error("a scratch repository could not be made");
  }
  if (objects) writeFileSync(join(dir, "objects", "info", "alternates"), `${objects}\n`);
  return { git, close };
}

/** What every refusal of a hand-over's form says: Pendulum builds one (handoverBuild); anything else is crafted. */
const HANDOVER_RECIPE = "Pendulum reads only git's own diff";

/**
 * Whether a section's body is git's own form for `path`: its header lines, then (unless it is a header alone: a mode,
 * an empty file) `--- a/<path>` or `/dev/null`, `+++ b/<path>` or `/dev/null`, and hunks whose lines are exactly as
 * many as their `@@` lines count. Prose, a stray line or a second patch inside it is no part of that form.
 */
function sectionShaped(section, { path, creates, deletes }) {
  const lines = section.split("\n");
  if (lines.at(-1) === "") lines.pop();
  let i = 1;
  while (i < lines.length && /^(index|old mode|new mode|new file mode|deleted file mode) /.test(lines[i])) i += 1;
  if (i === lines.length) return true;
  if (lines[i] !== `--- ${creates ? "/dev/null" : `a/${path}`}` || lines[i + 1] !== `+++ ${deletes ? "/dev/null" : `b/${path}`}`) return false;
  i += 2;
  if (i === lines.length) return false;
  while (i < lines.length) {
    const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(lines[i]);
    if (!h) return false;
    let [old, neu] = [h[1] === undefined ? 1 : Number(h[1]), h[2] === undefined ? 1 : Number(h[2])];
    for (i += 1; old > 0 || neu > 0; i += 1) {
      const l = lines[i];
      // An empty line is a blank context line (diff.suppressBlankEmpty writes them so; git apply takes it).
      if (l === undefined || !(l === "" || /^[ +-]/.test(l))) return false;
      if (l[0] !== "+") old -= 1;
      if (l[0] !== "-") neu -= 1;
      if (old < 0 || neu < 0) return false;
      if (/^\\ /.test(lines[i + 1] ?? "")) i += 1; // "\ No newline at end of file", in any git locale
    }
  }
  return true;
}

/**
 * A hand-over's sections as git writes them (handoverBuild: `git diff-tree -p --no-renames --full-index`), or {problem}: one
 * section per path, each opening `diff --git a/<path> b/<path>` on a name Pendulum shows under a protected path, with
 * its mode lines exact and regular-file modes only, and an `index` line of full ids (`hash` hex digits; all zeros for a
 * creation's pre-image), or a mode alone (its two mode lines only). [{path, text, creates, deletes, modeOnly, pre,
 * oldMode, newMode}]; the post-image id is never read.
 */
function handoverSections(text, { hash, protectedList }) {
  if (!text.startsWith("diff --git ")) return { problem: text.trim() ? `does not open with a \`diff --git\` line; ${HANDOVER_RECIPE}` : "changes no file" };
  const out = [];
  for (const section of text.split(/^(?=diff --git )/m)) {
    const head = /^diff --git a\/(\S+) b\/(\S+)\n/.exec(section);
    if (!head) return { problem: "names a file with characters other than letters, digits, `_`, `.`, `-` and `/`, or an empty, `.` or `..` segment" };
    if (head[1] !== head[2] || /^(similarity index|dissimilarity index|rename from|rename to|copy from|copy to) /m.test(section)) return { problem: "renames or copies a file: hand over the new file whole" };
    const path = head[1];
    const modeLines = section.split("\n").filter((l) => /^(old mode|new mode|new file mode|deleted file mode)\b/.test(l));
    if (modeLines.some((l) => !/^(old mode|new mode|new file mode|deleted file mode) \d{6}$/.test(l))) return { problem: `has a mode line for ${path} git does not write; ${HANDOVER_RECIPE}` };
    const mode = (name) => modeLines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1) ?? null;
    const index = new RegExp(`^index ([0-9a-f]{${hash}})\\.\\.([0-9a-f]{${hash}})(?: (\\d{6}))?$`, "m").exec(section);
    const creates = mode("new file mode") !== null;
    const deletes = mode("deleted file mode") !== null;
    const oldMode = creates ? "000000" : (mode("deleted file mode") ?? mode("old mode") ?? index?.[3] ?? null);
    const newMode = deletes ? "000000" : (mode("new file mode") ?? mode("new mode") ?? index?.[3] ?? null);
    // The name, the protected paths and the file type, as Pendulum holds git's read-back of the result (entriesProblem).
    const shape = entriesProblem([{ path, status: creates ? "A" : deletes ? "D" : "M", oldMode: oldMode ?? "100644", newMode: newMode ?? "100644" }], protectedList);
    if (shape) return { problem: shape };
    if (out.some((x) => x.path === path)) return { problem: `names ${path} in more than one section; ${HANDOVER_RECIPE}` };
    // A mode alone, as git writes it: its two mode lines and nothing else (no `index` line: the blob does not change).
    if (!index && mode("old mode") && mode("new mode") && section.split("\n").filter(Boolean).length === 3) {
      out.push({ path, text: section, modeOnly: true, oldMode, newMode });
      continue;
    }
    if (!index || !oldMode || !newMode || /^0+$/.test(index[1]) !== creates) return { problem: `has no full \`index\` line for ${path}; ${HANDOVER_RECIPE}` };
    if (!sectionShaped(section, { path, creates, deletes })) return { problem: `has lines in its section for ${path} outside git's hunks; ${HANDOVER_RECIPE}` };
    out.push({ path, text: section, creates, deletes, pre: creates ? null : index[1], oldMode, newMode });
  }
  return { sections: out };
}

/** How a hand-over's diff is written: no renames, external diff, textconv or colour, git's own prefixes. */
const HANDOVER_DIFF = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

/**
 * A hand-over (handover.mjs) as Pendulum publishes it, decided on exact blobs. The `patch` (built from the worker's
 * hand-over directory, or the one Pendulum published) must be in the form handoverBuild gives it (handoverSections);
 * anything else is refused, never guessed. For each path, O is its pre-image (the
 * blob and mode its `index` line names, which must be here, or none for a creation), P what git makes of the section
 * applied exactly (`git apply --cached`, no three-way, no fuzz) to O alone, and T the entry in `tree`. T equal to P: the
 * change has landed, and the path is left as it is. T equal to O: P. Otherwise a three-way merge of the content
 * (`git merge-file` on O, T and P as plain files) and of the mode (P's where T kept O's, T's where P did); a conflict,
 * or a creation or deletion where T is neither, is refused. The result tree is `tree` with those outcomes, and what is
 * published is git's own diff of `tree` to it (`--full-index`, no renames, external diff or textconv), held to
 * entriesProblem and patchTextProblem: never the worker's text. A change is never dropped and nothing is reverted.
 * Blob contents pass through as bytes, never decoded.
 *
 * It all runs in a fresh bare git directory beside `index`, with no system or global configuration or attributes and
 * no work tree, that borrows the objects of the repository `git(args, {input})` runs in (Pendulum's mirror, or a
 * person's clone): no config, attributes (its own, the trees' or a file's), merge driver or hook steers it. `tree` is
 * resolved there. `against` names the tree in a refusal. {ok: true, patch, files, tree} (none: patch "", `tree` the
 * result tree's id, for a clone to build the same) or {ok: false, problem}; with `keep`, also `kept`, each changed
 * file's {mode, bytes} in the result (null for a deletion), for handoverLay.
 */
/**
 * A fresh bare git directory beside `index`, with no system or global configuration or attributes and no work tree,
 * that borrows the objects of the repository `git(args)` runs in (Pendulum's mirror, or a person's clone): no config,
 * attributes (its own, a tree's or a file's), merge driver or hook of that repository steers what runs in it. `tree` is
 * resolved there. {dir, run, entry, treeId, commitId (the commit `tree` names, "" for a tree id), done} (`done` removes
 * it), or {problem}.
 */
async function scratchGit(git, { tree, index }) {
  const objects = (await git(["rev-parse", "--path-format=absolute", "--git-path", "objects"])).stdout.trim();
  const treeId = (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${tree}^{tree}`])).stdout.trim();
  if (!objects || !/^[0-9a-f]{40,64}$/.test(treeId)) return { problem: "could not be checked: git could not read the tree to apply it to" };
  // The commit `tree` names, when it names one (a tree id names none): the history a conflict's commit is read from.
  const commitId = (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${tree}^{commit}`])).stdout.trim();
  const dir = mkdtempSync(`${index}-`);
  const done = () => rmSync(dir, { recursive: true, force: true });
  const env = { PATH: process.env.PATH, HOME: dir, LANG: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_TEMPLATE_DIR: "", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  const gd = join(dir, "git");
  // No work tree, so no `.gitattributes` from one or from an index (update-index alone takes one, and reads none).
  const run = (args, { input, at = join(dir, "index"), bytes = false, maxBytes = 64 * 1024 * 1024 } = {}) => exec("git", ["--git-dir", gd, ...(args[0] === "update-index" ? ["--work-tree", dir] : []), ...args], { env: { ...env, GIT_INDEX_FILE: at }, input, maxBytes, ...(bytes ? { encoding: "buffer" } : {}) });
  // An entry (`mode id`, "" for none, null for anything but a regular file's blob) in `at`'s index, or in `treeish`.
  const entry = async (f, { at, treeish } = {}) => {
    const r = treeish ? await run(["ls-tree", "-z", treeish, "--", f]) : await run(["ls-files", "-s", "-z", "--", f], { at });
    if (r.stdout === "") return "";
    const m = /^(100644|100755) (?:blob )?([0-9a-f]{40,64})(?: 0)?\t([^\0]*)\0$/.exec(r.stdout);
    return m && m[3] === f ? `${m[1]} ${m[2]}` : null;
  };
  if ((await exec("git", ["init", "-q", "--bare", gd], { env })).code !== 0) {
    done();
    return { problem: "could not be checked: git could not make a scratch repository" };
  }
  mkdirSync(join(gd, "objects", "info"), { recursive: true });
  writeFileSync(join(gd, "objects", "info", "alternates"), `${objects}\n`);
  return { dir, run, entry, treeId, commitId, done };
}

/**
 * What `treeish` holds on protected paths: `files`, its regular files (100644, 100755) by path ({mode, id, size}), and
 * `others`, the paths of everything else there (a symlink, a submodule), which no hand-over directory holds.
 */
async function protectedFiles(run, treeish, protectedList) {
  const r = await run(["ls-tree", "-r", "-l", "-z", "--full-tree", treeish]);
  if (r.code !== 0 || r.truncated) return null;
  const files = {};
  const others = [];
  for (const line of r.stdout.split("\0")) {
    const m = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t(.+)$/s.exec(line);
    if (!m || !protectedTouched([m[5]], protectedList).length) continue;
    if (/^100(644|755)$/.test(m[1]) && m[2] === "blob") files[m[5]] = { mode: m[1], id: m[3], size: Number(m[4]) };
    else others.push(m[5]);
  }
  return { files, others };
}

/**
 * The bytes of the blobs `ids` names ({id: Buffer}), sized by `cat-file --batch-check` and read by `cat-file --batch`
 * in runs of at most 32 MB, each read whole; null when git fails or a read comes back short (never a part taken as
 * the file).
 */
async function blobBytes(run, ids) {
  if (!ids.length) return {};
  const check = await run(["cat-file", "--batch-check"], { input: `${ids.join("\n")}\n` });
  const sizes = check.code === 0 && !check.truncated ? check.stdout.trim().split("\n").map((l) => /^([0-9a-f]+) blob (\d+)$/.exec(l)) : [];
  if (sizes.length !== ids.length || sizes.some((m, k) => !m || m[1] !== ids[k])) return null;
  const blobs = sizes.map((m) => ({ id: m[1], size: Number(m[2]) }));
  const out = {};
  for (let i = 0; i < blobs.length; ) {
    const batch = [];
    let total = 0;
    while (i < blobs.length && (!batch.length || total + blobs[i].size <= 32 * 1024 * 1024)) {
      total += blobs[i].size;
      batch.push(blobs[i]);
      i += 1;
    }
    const r = await run(["cat-file", "--batch"], { input: `${batch.map((b) => b.id).join("\n")}\n`, bytes: true, maxBytes: total + batch.length * 128 + 1024 });
    if (r.code !== 0 || r.truncated) return null;
    let at = 0;
    for (const { id } of batch) {
      const eol = r.stdout.indexOf(10, at);
      const head = /^([0-9a-f]+) blob (\d+)$/.exec(r.stdout.subarray(at, eol).toString());
      if (!head || head[1] !== id || eol + 1 + Number(head[2]) > r.stdout.length) return null;
      out[id] = r.stdout.subarray(eol + 1, eol + 1 + Number(head[2]));
      at = eol + 1 + Number(head[2]) + 1;
    }
  }
  return out;
}

/**
 * The parsed sections of a hand-over's text as git reads them, in a scratch git (scratchGit): handoverSections, then git's
 * own read of the text (`apply --summary`, `apply --numstat`) naming exactly those sections, each once. {sections} or
 * {problem}.
 */
async function readSections(run, text, { hash, protectedList }) {
  const parsed = handoverSections(text, { hash, protectedList });
  if (parsed.problem) return parsed;
  if ((await run(["apply", "--summary", "-"], { input: text })).code !== 0) return { problem: "is no patch git can read" };
  // git reads exactly the sections parsed, each once: nothing else in the text is a patch to it.
  const read = await run(["apply", "--numstat", "-z", "-"], { input: text });
  const named = read.stdout.split("\0").filter(Boolean).map((l) => l.replace(/^[-\d]+\t[-\d]+\t/, ""));
  if (read.code !== 0 || named.join("\0") !== parsed.sections.map((x) => x.path).join("\0")) return { problem: `has more patch in it than its sections; ${HANDOVER_RECIPE}` };
  return parsed;
}

/** A file's lines as bytes, each with its own line feed (the last without one when the file ends without one). */
function linesOf(bytes) {
  const out = [];
  for (let at = 0; at < bytes.length; ) {
    const eol = bytes.indexOf(10, at);
    const end = eol < 0 ? bytes.length : eol + 1;
    out.push(bytes.subarray(at, end));
    at = end;
  }
  return out;
}

/**
 * Two changes to one file from base `o` (bytes) merged on git's own ranges, where `git merge-file` refuses changes that
 * only touch (#1181: an edit to the line after the one the hand-over edits): `ours` and `theirs` ({hunks, bytes}: kept.mjs
 * hunksOf of git's `-U0` diff from `o`, and the side's bytes). Each hunk replaces its own run of `o`'s lines (an
 * insertion an empty run between two lines); where no two runs overlap and no two insertions fall between the same two
 * lines, every line of the result has one source, so the merge is unique. A change both sides made alike is made once.
 * {bytes} or {clash: the hunks of `ours` a hunk of `theirs` overlaps}.
 */
function spliceChanges(o, ours, theirs) {
  const base = linesOf(o);
  const runs = [ours, theirs].flatMap((side, k) => {
    const lines = linesOf(side.bytes);
    return side.hunks.map((h) => {
      // git's `-a,0` is an insertion after line a; `-a,c` replaces lines a to a+c-1. Its new side is `+b,n`.
      const start = h.count ? h.from - 1 : h.from;
      const now = h.toCount ? lines.slice(h.to - 1, h.to - 1 + h.toCount) : [];
      return { ours: k === 0, hunk: h, start, end: start + h.count, bytes: Buffer.concat(now) };
    });
  });
  runs.sort((a, b) => a.start - b.start || a.end - b.end);
  const kept = [];
  const clash = [];
  for (const r of runs) {
    const last = kept.at(-1);
    if (last && last.start === r.start && last.end === r.end && last.bytes.equals(r.bytes)) continue;
    if (last && (r.start < last.end || (r.start === r.end && last.start === last.end && r.start === last.start))) clash.push(last.ours ? last.hunk : r.hunk);
    else kept.push(r);
  }
  if (clash.length) return { clash };
  const out = [];
  let at = 0;
  for (const r of kept) {
    out.push(...base.slice(at, r.start), r.bytes);
    at = r.end;
  }
  out.push(...base.slice(at));
  return { bytes: Buffer.concat(out) };
}

/**
 * The commits behind a conflict on `f` in `commit`'s history (scratchGit's `commitId`), so a refusal names the change
 * it met: for `ranges` ([first, last] lines of `f` as `commit` has them), each line's commit by `git blame`; with none
 * (a whole-file change: a creation, deletion or mode), the newest commit that changed `f`. [] with no commit or when
 * git cannot say (a shallow clone).
 */
async function changedBy(run, commit, f, ranges = []) {
  if (!commit) return [];
  if (!ranges.length) {
    const r = await run(["log", "-1", "--format=%H", "--no-renames", commit, "--", f]);
    return r.code === 0 && r.stdout.trim() ? [r.stdout.trim()] : [];
  }
  const r = await run(["blame", "--porcelain", ...ranges.flatMap(([a, b]) => ["-L", `${a},${b}`]), commit, "--", f]);
  if (r.code !== 0) return [];
  // Each line's entry opens with `<commit> <old line> <new line>`, after the tab-led content of the line before.
  const lines = r.stdout.split("\n");
  return [...new Set(lines.filter((l, k) => l && (k === 0 || lines[k - 1][0] === "\t")).map((l) => l.split(" ")[0]))];
}

/**
 * One section's outcome on `treeId` (checkHandover's rule, decided on exact blobs): {set: entry} (`mode id`, "" for a
 * deletion) for the change to make, {landed: true} when the tree has it already, {clash} (the refusal, with `commits`:
 * the commits of the tree's history that made the change it conflicts with, changedBy) when it conflicts with the
 * tree's own change, or {problem} when the section itself cannot be checked.
 */
async function sectionOutcome(scratch, x, { treeId, against }) {
  const { dir, run, entry, commitId } = scratch;
  const f = x.path;
  const clashOf = async (ranges) => {
    const commits = await changedBy(run, commitId, f, ranges);
    const who = commits.length ? commits.map((c) => `commit ${c.slice(0, 12)}`).join(" and ") : against;
    return { clash: { ok: false, problem: `conflicts with ${who}'s change to ${f}`, commits } };
  };
  // A change of type, named as one: a file where `tree` has a directory, or one under a file of its.
  const dirAt = async () => (await run(["ls-tree", "-r", "-z", "--name-only", treeId, "--", f])).stdout.split("\0").some((p) => p.startsWith(`${f}/`));
  // A mode alone is decided on the mode `tree` gives the file: landed, to change, or something else there.
  if (x.modeOnly) {
    const [tm, tb] = ((await entry(f, { treeish: treeId })) || " ").split(" ");
    if (!tb) return clashOf();
    if (tm === x.oldMode) return { set: `${x.newMode} ${tb}` };
    return tm === x.newMode ? { landed: true } : clashOf();
  }
  const side = join(dir, "side");
  rmSync(side, { force: true });
  if ((await run(["read-tree", "--empty"], { at: side })).code !== 0) return { problem: "could not be checked: git could not make a scratch index" };
  if (!x.creates) {
    if ((await run(["cat-file", "-t", x.pre])).stdout.trim() !== "blob") return { problem: `starts ${f} from blob ${x.pre.slice(0, 12)}, which this repository does not have (a shallow clone lacks it); ${HANDOVER_RECIPE}` };
    if ((await run(["update-index", "--add", "--cacheinfo", `${x.oldMode},${x.pre},${f}`], { at: side })).code !== 0) return { problem: `could not be checked: git could not stage the pre-image of ${f}` };
  }
  if ((await run(["apply", "--cached", "-"], { at: side, input: x.text })).code !== 0) return { problem: `does not apply to its own pre-image of ${f}; ${HANDOVER_RECIPE}` };
  const held = (await run(["ls-files", "-z"], { at: side })).stdout.split("\0").filter(Boolean);
  if (held.join("\0") !== (x.deletes ? "" : f)) return { problem: `has more patch in its section for ${f} than ${f}; ${HANDOVER_RECIPE}` };
  const O = x.creates ? "" : `${x.oldMode} ${x.pre}`;
  const P = await entry(f, { at: side });
  if (P === null || (P && P.split(" ")[0] !== x.newMode)) return { problem: `does not apply to its own pre-image of ${f}; ${HANDOVER_RECIPE}` };
  const T = await entry(f, { treeish: treeId });
  if (T === null && (await dirAt())) return { clash: { ok: false, problem: `turns ${f}, a directory on ${against}, into a file: a person makes that change of type by hand` } };
  if (T === P) return { landed: true };
  if (T === O) return { set: P };
  if (!O || !P || !T) return clashOf();
  const [[om, ob], [tm, tb], [pm, pb]] = [O, T, P].map((e) => e.split(" "));
  const mode = tm === om ? pm : pm === om ? tm : tm === pm ? tm : null;
  if (!mode) return clashOf();
  let blob = tb === ob ? pb : pb === ob ? tb : tb === pb ? tb : null;
  if (!blob) {
    const files = [];
    const bytes = {};
    for (const [name, id] of [["t", tb], ["o", ob], ["p", pb]]) {
      // Bytes as git holds them: nothing is decoded here, so a byte that is no UTF-8 stays that byte.
      const content = await run(["cat-file", "blob", id], { bytes: true });
      if (content.code !== 0) return { problem: `could not be checked: git could not read ${f}` };
      writeFileSync(join(dir, name), content.stdout);
      files.push(join(dir, name));
      bytes[name] = content.stdout;
    }
    const merged = await run(["merge-file", "-p", "--", ...files], { bytes: true });
    let result = merged.code === 0 ? merged.stdout : null;
    if (result === null) {
      // git refuses changes that touch as well as ones that overlap: the two changes merged on git's own ranges, and
      // refused only where they overlap (#1181).
      const [ours, theirs] = await Promise.all([tb, pb].map((id) => run(["diff", ...U0, ...HANDOVER_DIFF, ob, id])));
      if (ours.code !== 0 || theirs.code !== 0) return { problem: `could not be checked: git could not diff ${f}` };
      const sides = [{ hunks: hunksOf(ours.stdout), bytes: bytes.t }, { hunks: hunksOf(theirs.stdout), bytes: bytes.p }];
      // A side git shows no line of (a binary file) is no change merged by lines.
      if (sides.some((side) => !side.hunks.length)) return clashOf();
      const spliced = spliceChanges(bytes.o, ...sides);
      if (spliced.clash) return clashOf(spliced.clash.filter((h) => h.toCount).map((h) => [h.to, h.to + h.toCount - 1]));
      result = spliced.bytes;
    }
    const written = await run(["hash-object", "-w", "--stdin"], { input: result });
    if (written.code !== 0) return { problem: `could not be checked: git could not write ${f}` };
    blob = written.stdout.trim();
  }
  // A result `tree` has already (the change landed, and the file changed again elsewhere since) is no change to make.
  return `${mode} ${blob}` === T ? { landed: true } : { set: `${mode} ${blob}` };
}

/**
 * `outcomes` ([path, entry]) placed in the scratch index on `treeId`: "" once all are, else the path git could not
 * place (a change of type: a file where the tree has a directory, or one under its file).
 */
async function placeOutcomes(run, treeId, outcomes) {
  if ((await run(["read-tree", treeId])).code !== 0) return null;
  for (const [f, e] of outcomes) {
    const set = e ? ["update-index", "--add", "--cacheinfo", `${e.replace(" ", ",")},${f}`] : ["update-index", "--force-remove", "--", f];
    if ((await run(set)).code !== 0) return f;
  }
  return "";
}

export async function checkHandover(git, { patch, tree, index, against, protectedList, keep = false }) {
  const text = String(patch ?? "");
  const before = patchTextProblem(text);
  if (before) return { ok: false, problem: before };
  const scratch = await scratchGit(git, { tree, index });
  if (scratch.problem) return { ok: false, problem: scratch.problem };
  const { dir, run, entry, treeId } = scratch;
  try {
    const parsed = await readSections(run, text, { hash: treeId.length, protectedList });
    if (parsed.problem) return { ok: false, problem: parsed.problem };
    const outcomes = [];
    for (const x of parsed.sections) {
      const o = await sectionOutcome(scratch, x, { treeId, against });
      if (o.problem) return { ok: false, problem: o.problem };
      if (o.clash) return o.clash;
      if (o.set !== undefined) outcomes.push([x.path, o.set]);
    }
    const unplaced = await placeOutcomes(run, treeId, outcomes);
    if (unplaced === null) return { ok: false, problem: "could not be checked: git could not read the tree to apply it to" };
    if (unplaced) {
      const isDir = (await run(["ls-tree", "-r", "-z", "--name-only", treeId, "--", unplaced])).stdout.split("\0").some((p) => p.startsWith(`${unplaced}/`));
      return isDir ? { ok: false, problem: `turns ${unplaced}, a directory on ${against}, into a file: a person makes that change of type by hand` } : { ok: false, problem: `puts ${unplaced} under a path ${against} has as a file: a person makes that change of type by hand` };
    }
    const result = (await run(["write-tree"])).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(result)) return { ok: false, problem: "could not be checked: git could not write the result" };
    // Tree to tree, with no index at all: git's diff reads no attributes of either tree.
    const bare = { at: join(dir, "no-index") };
    const raw = await run(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", treeId, result], bare);
    const entries = raw.code === 0 ? rawEntries(raw.stdout) : null;
    if (entries && !entries.length) return { ok: true, patch: "", files: [], tree: result, ...(keep ? { kept: {} } : {}) };
    const problem = entriesProblem(entries, protectedList);
    if (problem) return { ok: false, problem };
    const files = entries.map((e) => e.path);
    const diff = await run(["diff-tree", "-r", "-p", "--full-index", ...HANDOVER_DIFF, treeId, result], { ...bare, bytes: true });
    if (diff.code !== 0) return { ok: false, problem: "could not be read back from git" };
    // The published text must be the bytes git wrote: a line that is not UTF-8 could not be applied from the comment.
    const patch = diff.stdout.toString("utf8");
    if (!Buffer.from(patch, "utf8").equals(diff.stdout)) return { ok: false, problem: `touches lines that are not UTF-8 in ${files.join(", ")}; a person adds that change by hand` };
    const after = patchTextProblem(patch);
    if (after) return { ok: false, problem: after };
    if (!keep) return { ok: true, patch, files, tree: result };
    // `keep`: the result's files as bytes ({path: {mode, bytes}}, null for a deletion), before this directory goes.
    const now = Object.fromEntries(await Promise.all(files.map(async (f) => [f, await entry(f, { treeish: result })])));
    const bytes = await blobBytes(run, [...new Set(Object.values(now).filter(Boolean).map((e) => e.split(" ")[1]))]);
    if (!bytes) return { ok: false, problem: "could not be read back from git" };
    const kept = Object.fromEntries(files.map((f) => [f, now[f] ? { mode: now[f].split(" ")[0], bytes: bytes[now[f].split(" ")[1]] } : null]));
    return { ok: true, patch, files, tree: result, kept };
  } finally {
    scratch.done();
  }
}

/**
 * Whether tree-ish `head` (an open hand-over PR's head, #1181) carries hand-over `patch` as checkHandover just made it on
 * `tree` (its `patch` and `files`): git's own diff from `tree` to `head` on those files, written as checkHandover writes
 * one, is that patch, so the PR changes them exactly as Pendulum would post. false for no patch, or a tree git cannot
 * read. Nothing is written to `git`'s repository.
 */
export async function handoverCarried(git, { tree, head, patch, files = [], index }) {
  if (!patch || !files.length) return false;
  const scratch = await scratchGit(git, { tree, index });
  if (scratch.problem) return false;
  try {
    const at = (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${head}^{tree}`])).stdout.trim();
    if (!at) return false;
    const diff = await scratch.run(["--literal-pathspecs", "diff-tree", "-r", "-p", "--full-index", ...HANDOVER_DIFF, scratch.treeId, at, "--", ...files], { at: join(scratch.dir, "no-index"), bytes: true });
    return diff.code === 0 && diff.stdout.toString("utf8") === patch;
  } finally {
    scratch.done();
  }
}

/**
 * Where a hand-over Pendulum published stands on `tree` (the default branch's head, #1102), decided as checkHandover
 * decides each file, on exact blobs, but for every file rather than up to the first conflict: {kind, landed, pending,
 * conflicts} with each file's path in one of the three lists. `applied`: the tree has every change already (each file
 * `landed`), so nothing is owed whatever the label says; `applies`: no file conflicts, and `pending` are those it still
 * changes; `stale`: `conflicts` are the files where the tree's own change clashes with it (or a change of type), so it
 * needs re-deriving, never pushing as it is. {kind: "unknown", why} when it cannot be checked (its text, or a pre-image
 * blob `git`'s repository lacks). The text is Pendulum's own comment's, so any path is taken (no protected list here:
 * the paths are those its sections name). Nothing is written to `git`'s repository.
 */
export async function handoverStanding(git, { patch, tree, index }) {
  const text = String(patch ?? "");
  const textProblem = patchTextProblem(text);
  if (textProblem) return { kind: "unknown", why: `the hand-over ${textProblem}` };
  const scratch = await scratchGit(git, { tree, index });
  if (scratch.problem) return { kind: "unknown", why: `the hand-over ${scratch.problem}` };
  const { run, treeId } = scratch;
  try {
    const parsed = await readSections(run, text, { hash: treeId.length, protectedList: patchFiles(text) });
    if (parsed.problem) return { kind: "unknown", why: `the hand-over ${parsed.problem}` };
    const out = { landed: [], pending: [], conflicts: [] };
    const outcomes = [];
    for (const x of parsed.sections) {
      const o = await sectionOutcome(scratch, x, { treeId, against: "the default branch" });
      if (o.problem) return { kind: "unknown", why: `the hand-over ${o.problem}` };
      if (o.clash) out.conflicts.push(x.path);
      else if (o.landed) out.landed.push(x.path);
      else outcomes.push([x.path, o.set]);
    }
    // Each change left placed on the tree one at a time: one git cannot place is a change of type, so a conflict.
    for (const one of outcomes) {
      const unplaced = await placeOutcomes(run, treeId, [one]);
      if (unplaced === null) return { kind: "unknown", why: "the hand-over could not be checked: git could not read the tree to apply it to" };
      (unplaced ? out.conflicts : out.pending).push(one[0]);
    }
    return { kind: out.conflicts.length ? "stale" : out.pending.length ? "applies" : "applied", ...out };
  } finally {
    scratch.done();
  }
}

/**
 * The blobs a hand-over's text starts each file from ({path, pre}: `pre` the pre-image's id, null for a file it
 * creates), read as checkHandover reads its sections (handoverSections), for a reader that must fetch them before it can
 * check the text (owed.mjs); null when the text is not in that form. `hash`: the repository's id length (40 or 64).
 */
export function handoverPreImages(patch, hash = 40) {
  const parsed = handoverSections(String(patch ?? ""), { hash, protectedList: patchFiles(String(patch ?? "")) });
  return parsed.problem ? null : parsed.sections.map((x) => ({ path: x.path, pre: x.creates || x.modeOnly ? null : x.pre }));
}

/**
 * A stage's hand-over directory as Pendulum lays it ($PENDULUM_HANDOVER, handoff.mjs): `tree`'s regular files on the
 * protected paths, base B, with the hand-over Pendulum published (`published`) laid onto them as checkHandover decides
 * it on exact blobs. Returns {base: B's tree id, files: {path: {mode, bytes, id: B's blob for a file as B has it}}, laid: whether `published` is in
 * them, current: the hand-over the files make, git's diff from B ("" for none: handoverBuild's form, for the stage to
 * compare its own against), pending: when `published` conflicts with `tree`, its files (it is not laid, and conflict
 * says why), conflict, against, applied}; {problem} when the tree cannot be read. Nothing is written to `git`'s
 * repository: a laid file is read back from the directory as bytes. `applied`: someone who can write
 * has applied `published` (handoff.mjs handoverApplied: took its label off), so it is history: never laid, never
 * pending, B alone.
 */
export async function handoverLay(git, { tree, published = null, applied = false, index, against, protectedList }) {
  const scratch = await scratchGit(git, { tree, index });
  if (scratch.problem) return { problem: scratch.problem };
  try {
    const base = await protectedFiles(scratch.run, scratch.treeId, protectedList);
    const bytes = base && (await blobBytes(scratch.run, [...new Set(Object.values(base.files).map((e) => e.id))]));
    if (!bytes) return { problem: "could not be checked: git could not read the tree to apply it to" };
    const files = Object.fromEntries(Object.entries(base.files).map(([f, e]) => [f, { mode: e.mode, id: e.id, bytes: bytes[e.id] }]));
    const none = { base: scratch.treeId, files, laid: false, current: "", pending: null, conflict: null, against, applied: !!applied };
    if (applied || !String(published ?? "").trim()) return none;
    const c = await checkHandover(git, { patch: published, tree, index, against, protectedList, keep: true });
    if (!c.ok) return { ...none, pending: patchFiles(published), conflict: c.problem };
    // A laid file carries no id: only B's blobs, which B's tree keeps from gc, are ever named by id after this.
    for (const [f, e] of Object.entries(c.kept)) {
      if (e) files[f] = { mode: e.mode, bytes: e.bytes };
      else delete files[f];
    }
    return { ...none, laid: true, current: c.patch };
  } finally {
    scratch.done();
  }
}

/** A blob's id as git computes it, for the hash `like` (a 40- or 64-digit id) names: no object is written. */
const blobId = (bytes, like) => createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * The hand-over in a stage's hand-over directory, as git's own diff from base B (`base`, the tree handoverLay laid) to
 * B with its protected regular files replaced by the directory's (`files`, {path: {x, bytes} or {x, id}}: every file
 * there, `id` for one whose bytes are a blob the repository has, as handoverLay laid it; a file of B's gone from it is
 * a deletion): `--full-index`, no renames, external diff or textconv, the bytes hashed as they are (no filter or
 * attribute). `odd`: what the directory holds that is no regular file, refused by name, as is a file on no protected
 * path, or one that turns a directory of B's into a file or the other way. {ok: true, patch} ("" when nothing differs
 * from B) or {ok: false, problem}.
 */
export async function handoverBuild(git, { base, files = {}, odd = [], index, protectedList }) {
  if (odd.length) return { ok: false, problem: `holds ${odd.join(", ")}: only regular files are handed over` };
  const outside = Object.keys(files).filter((f) => !protectedTouched([f], protectedList).length);
  if (outside.length) return { ok: false, problem: `holds ${outside.join(", ")}, on no protected path: commit a change there, never hand it over` };
  const scratch = await scratchGit(git, { tree: base, index });
  if (scratch.problem) return { ok: false, problem: scratch.problem };
  const { run, treeId } = scratch;
  try {
    const tree = await protectedFiles(run, treeId, protectedList);
    if (!tree) return { ok: false, problem: "could not be checked: git could not read the tree to apply it to" };
    const was = tree.files;
    // A change of type, named: a file where the branch has a directory, or one under its symlink or submodule.
    const all = [...Object.keys(was), ...tree.others];
    for (const f of Object.keys(files).filter((p) => !was[p])) {
      if (all.some((q) => q.startsWith(`${f}/`))) return { ok: false, problem: `turns ${f}, a directory on the branch, into a file: a person makes that change of type by hand` };
      const under = tree.others.find((q) => f.startsWith(`${q}/`));
      if (under) return { ok: false, problem: `puts ${f} under ${under}, which the branch has as a symlink or submodule: a person makes that change of type by hand` };
    }
    const lines = Object.keys(was)
      .filter((f) => !files[f])
      .map((f) => `0 ${"0".repeat(treeId.length)}\t${f}`);
    for (const [f, { bytes, id: given, x }] of Object.entries(files)) {
      const mode = x ? "100755" : "100644";
      let id = bytes ? blobId(bytes, treeId) : given;
      if (bytes && id !== was[f]?.id) {
        const w = await run(["hash-object", "-w", "--no-filters", "--stdin"], { input: bytes });
        if (w.code !== 0) return { ok: false, problem: `could not be checked: git could not write ${f}` };
        id = w.stdout.trim();
      }
      if (id !== was[f]?.id || mode !== was[f]?.mode) lines.push(`${mode} ${id}\t${f}`);
    }
    if (!lines.length) return { ok: true, patch: "" };
    if ((await run(["read-tree", treeId])).code !== 0) return { ok: false, problem: "could not be checked: git could not read the tree to apply it to" };
    // A file where B has a directory, or the other way, is one git cannot place.
    if ((await run(["update-index", "-z", "--index-info"], { input: `${lines.join("\0")}\0` })).code !== 0) return { ok: false, problem: "puts a file where the branch has a directory, or a directory where it has a file" };
    const result = (await run(["write-tree"])).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(result)) return { ok: false, problem: "could not be checked: git could not write the result" };
    const diff = await run(["diff-tree", "-r", "-p", "--full-index", ...HANDOVER_DIFF, treeId, result], { at: join(scratch.dir, "no-index"), bytes: true });
    if (diff.code !== 0) return { ok: false, problem: "could not be read back from git" };
    const patch = diff.stdout.toString("utf8");
    if (!Buffer.from(patch, "utf8").equals(diff.stdout)) return { ok: false, problem: "changes lines that are not UTF-8; a person adds that change by hand" };
    return { ok: true, patch };
  } finally {
    scratch.done();
  }
}
