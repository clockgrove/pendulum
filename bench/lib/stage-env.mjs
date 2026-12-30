// stage-env.mjs: the env a bench job runs its harness on, sandboxed as a local review stage is (review-replay.mjs's
// reviewer).
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLAUDE_PROBE_SCRIPT, scrubbedEnv } from "../../plugin/scripts/lib/harness.mjs";
import { credentialPaths, harnessInstall, harnessOuterSettings, ownLogin, pinGitDir, readGitPin, sandboxOwnReads, srtSettings, stageLogin, startMarkDir, writeOuterBwrap } from "../../plugin/scripts/lib/local.mjs";
import { whichSync } from "../../plugin/scripts/lib/proc.mjs";

/**
 * The env a bench job's harness runs on, as a local review stage's (backend.mjs LOCAL, lib/local.mjs stageEnv): its harness
 * process in srt (harnessOuterSettings) and its commands in Claude Code's own sandbox (PENDULUM_LOCAL_SANDBOX), on the
 * job's empty home with the login's folder named (CLAUDE_CONFIG_DIR, as an account's), no network but the model's own
 * hosts, every credential store denied, and nothing of the home readable but its tree, its home and temp directory, the
 * login's folder (its projects denied: other jobs' transcripts) and the harness's install. `plugin`: the folder of the
 * plugin the job runs, perhaps another checkout's; it loads Pendulum's skills and agent definitions as a stage does,
 * from the copy checkout.mjs installPlugin makes in the usage directory when given this env (claudePlugin), never from
 * the tree's .claude or the developer's installed plugins.
 */
export function stageEnv({ root, tree, home, tmp }, { plugin = null } = {}) {
  const realHome = homedir();
  const loginEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || join(realHome, ".claude") };
  const own = stageLogin("claude", loginEnv, realHome);
  const credentials = credentialPaths(realHome, loginEnv, { own });
  const bin = whichSync("claude");
  // The harness's release, readable under the home's read-deny: its installer's directory (harnessInstall), else the one
  // its command really is in.
  const install = [...harnessInstall(bin, realHome), ...(bin ? [bin, dirname(realpathSync(bin))] : [])];
  const sandboxDir = join(root, ".sandbox");
  // Where each sandbox's launches mark their start, made before the settings that name it (srt leaves out a path that is
  // not there), and what the sandboxes themselves run (srt's own package): readable in every one, as in a stage's.
  const srtFile = join(sandboxDir, "srt.json");
  const starts = startMarkDir(srtFile);
  mkdirSync(starts, { recursive: true, mode: 0o700 });
  const sandboxReads = [starts, ...sandboxOwnReads({ home: realHome, credentials })];
  const pin = join(sandboxDir, "git-pin");
  pinGitDir(tree, pin);
  // The stage's usage directory: Pendulum's sandbox probe (harness.mjs claudeLocalCheck) keeps its throwaway config in its
  // `harness` folder, the one part of it the harness may write.
  const usage = join(root, "usage");
  mkdirSync(join(usage, "harness"), { recursive: true });
  const outer = harnessOuterSettings({ harness: "claude", domains: [], writable: [tree, home, tmp, join(usage, "harness")], clone: tree, home: realHome, env: loginEnv, credentials, readOnly: [usage], install, bwrapPath: writeOuterBwrap("claude", join(sandboxDir, "outer")) });
  // The login's folder shows its login alone (lib/local.mjs ownLogin: `.credentials.json` and `.claude.json`): every other
  // entry there (history.jsonl, projects, jobs, file-history, backups, sessions...) is denied, by name as it stands when
  // the job starts. The folder itself stays the real one, so a token refresh (written beside the file, then renamed)
  // lands in the login every other session of this machine shares; a copy of it would refresh apart from them.
  const loginFiles = new Set(ownLogin("claude", loginEnv, realHome).map((f) => resolve(f)));
  const loginState = readdirSync(own.dir).map((n) => join(own.dir, n)).filter((f) => !loginFiles.has(resolve(f)));
  outer.filesystem.denyRead = [...outer.filesystem.denyRead, realHome, ...loginState, "/tmp", "/var/tmp", "/dev/shm"];
  // Re-opened under the home's read-deny: the job's own directories, the login's folder, Pendulum's sandbox probe,
  // and what the sandboxes themselves run (srt's own package).
  outer.filesystem.allowRead = [...(outer.filesystem.allowRead || []), tree, home, tmp, usage, loginEnv.CLAUDE_CONFIG_DIR, dirname(dirname(CLAUDE_PROBE_SCRIPT)), ...(plugin ? [plugin] : []), ...sandboxReads];
  const outerFile = join(sandboxDir, "srt-harness.json");
  writeFileSync(outerFile, JSON.stringify(outer, null, 2));
  const gitFile = join(sandboxDir, "srt-git.json");
  writeFileSync(gitFile, JSON.stringify(srtSettings({ domains: [], writable: [tree, tmp], home: realHome, credentials, readOnly: [], readable: sandboxReads }), null, 2));
  writeFileSync(srtFile, JSON.stringify(srtSettings({ domains: [], writable: [tree, tmp], clone: tree, home: realHome, credentials, readOnly: [], readable: sandboxReads }), null, 2));
  const base = scrubbedEnv(process.env, { CI: "true" });
  for (const k of Object.keys(base)) if (/^(GH_|GITHUB_|SSH_AUTH_SOCK|GPG_)/.test(k)) delete base[k];
  // No version manager's shims: srt is a node script, started outside its own sandbox, and a mise shim there, in a tree
  // whose mise.toml pins a node this machine lacks, downloads and installs it (into the job's home) before the sandbox
  // exists. The node this bench runs on comes first instead, and mise is kept offline.
  const path = [dirname(process.execPath), ...String(base.PATH || "").split(":").filter((d) => d && !/\/mise\/(shims|installs)\b/.test(d))].join(":");
  return {
    ...base,
    PATH: path,
    MISE_OFFLINE: "1",
    HOME: home,
    TMPDIR: tmp,
    PENDULUM_USAGE_DIR: usage,
    ...loginEnv,
    PENDULUM_LOCAL_SRT: srtFile,
    PENDULUM_LOCAL_SRT_GIT: gitFile,
    PENDULUM_LOCAL_SRT_HARNESS: outerFile,
    PENDULUM_LOCAL_SANDBOX: JSON.stringify({ gitId: readGitPin(pin), gitPin: pin, addDirs: [tmp], cacheDirs: [], readDirs: [], readable: sandboxReads, domains: [], clone: tree, readOnly: [], credentials, ...(plugin ? { claudeDir: join(usage, "claude") } : {}) }),
  };
}
