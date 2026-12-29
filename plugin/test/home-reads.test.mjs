import "./temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TRANSCRIPT_EXIT, claudeProjectLink, claudeTranscript, cliInstall, codexLocalConfig, credentialPaths, harnessHiddenLinks, harnessLinks, harnessOuterSettings, hiddenHome, homeBut, localReads, localSandbox, sandboxOwnReads, srtSettings, startMarkDir, stageLogin, stageReads, toolchainHomes, toolchainMoved, transcriptLaunch } from "../scripts/lib/local.mjs";
import { localNode, localToolchain, localTools } from "../scripts/lib/copilot-runner.mjs";
import { machineFile } from "../scripts/lib/machine.mjs";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { SANDBOX_START, markedArgs, startFifo } from "../scripts/lib/proc.mjs";
import { homeReadRows } from "../scripts/doctor.mjs";

// #1370: every local sandbox hides the home directory and allow-lists what a stage reads under it, rather than
// denying a fixed list of credential stores and leaving the rest of the home readable. The decisions, on plain values.

/** A home with a project, another project, a toolchain folder holding a credential file, and a credential store. */
function home() {
  const h = mkdtempSync(join(tmpdir(), "home-"));
  const ws = join(h, "work", "proj", ".pendulum", "7");
  for (const d of [join(ws, "clone"), join(ws, "usage", "harness"), join(h, "work", "other"), join(h, ".cargo", "bin"), join(h, ".ssh"), join(h, "notes")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(h, ".cargo", "credentials.toml"), "");
  writeFileSync(join(h, ".bash_history"), "");
  return { h, ws, clone: join(ws, "clone"), usage: join(ws, "usage"), cargo: join(h, ".cargo"), credentials: [join(h, ".ssh"), join(h, ".cargo", "credentials.toml")] };
}

test("Pendulum's command sandbox hides the home and reads only what it is given; a credential store stays denied inside an allowed folder", () => {
  const { h, clone, usage, cargo, credentials } = home();
  const fs = srtSettings({ home: h, env: {}, credentials, clone, writable: [clone], readable: [usage, cargo, join(h, ".ssh", "keys")], platform: "linux" }).filesystem;
  assert.equal(fs.denyRead[0], h, "the home itself is denied, not a list of names in it");
  assert.deepEqual(fs.allowRead, [clone, usage, cargo], "the clone, the usage directory and the toolchain; nothing inside a credential store");
  assert.ok(fs.denyRead.includes(join(cargo, "credentials.toml")), "the credential file inside the allowed toolchain folder is still denied");
});

test("on Linux a writable folder inside a readable one is named as hidden too, so srt binds it back writable last", () => {
  const { h, usage } = home();
  const harness = join(usage, "harness");
  assert.deepEqual(hiddenHome({ home: h, allow: [usage], writable: [harness], platform: "linux" }).denyRead, [h, harness]);
  assert.deepEqual(hiddenHome({ home: h, allow: [usage], writable: [harness], platform: "darwin" }).denyRead, [h]);
});

test("the outer sandbox hides the home but the harness's own state and what it is given; only its release is read inside a login folder", () => {
  const { h, clone, usage, credentials } = home();
  const other = join(h, ".codex-b");
  const release = join(other, "packages", "standalone", "releases");
  const fs = harnessOuterSettings({ harness: "codex", home: h, env: { CODEX_HOME: join(h, ".codex-a") }, credentials: [...credentials, other], clone, writable: [clone], install: [release], readable: [usage, join(other, "sessions")] }).filesystem;
  assert.equal(fs.denyRead[0], h);
  assert.ok(fs.allowRead.includes(join(h, ".codex-a")) && fs.allowRead.includes(usage) && fs.allowRead.includes(release));
  assert.ok(!fs.allowRead.includes(join(other, "sessions")), "nothing else inside another login's folder");
});

test("Codex's sandbox denies every entry of the home but the paths down to what the stage reads", () => {
  const { h, ws, clone, usage, cargo, credentials } = home();
  const config = (homeRead) => codexLocalConfig({ home: h, env: { PATH: "" }, clone, addDirs: [], readOnly: [usage], credentials, secrets: credentials, homeRead, exists: () => false }).join(" ");
  const hidden = config([cargo]);
  for (const p of [join(h, ".bash_history"), join(h, "notes"), join(h, "work", "other"), join(h, ".ssh"), join(cargo, "credentials.toml")]) assert.ok(hidden.includes(`${JSON.stringify(p)}="deny"`), `${p} is denied`);
  for (const p of [h, join(h, "work"), ws, clone, usage, cargo]) assert.ok(!hidden.includes(`${JSON.stringify(p)}="deny"`), `${p} is on the way to, or is, what the stage reads`);
  assert.ok(!config(null).includes(JSON.stringify(join(h, "notes"))), "a runner's home is the agent's own: nothing of it is hidden");
});

test("a kept path reached through a link keeps its real folder in reach", () => {
  const { h } = home();
  mkdirSync(join(h, "data", "proj"), { recursive: true });
  symlinkSync(join(h, "data", "proj"), join(h, "linked"));
  const denied = homeBut(h, [join(h, "linked")]);
  assert.ok(!denied.includes(join(h, "data")) && !denied.includes(join(h, "data", "proj")) && !denied.includes(join(h, "linked")));
  assert.ok(denied.includes(join(h, "notes")));
});

test("a `read` entry opens a path inside the home, never a credential store, the home itself, a path outside it, or one that holds Pendulum's own cache", () => {
  const { h, credentials } = home();
  mkdirSync(join(h, ".cache", "pendulum", "s"), { recursive: true });
  mkdirSync(join(h, ".cache", "ms-playwright"));
  const got = localReads(["~/notes", join(h, ".ssh", "id"), "~", "/etc", "notes", "~/absent", join(h, ".cargo"), "~/.cache", "~/.cache/ms-playwright"], { home: h, credentials });
  assert.deepEqual(got.paths, [join(h, "notes"), join(h, ".cargo"), join(h, ".cache", "ms-playwright")], "a folder above a credential file is taken: the file stays denied inside it");
  assert.deepEqual(got.dropped.map((d) => d.entry), [join(h, ".ssh", "id"), "~", "/etc", "notes", "~/absent", "~/.cache"], "~/.cache holds every other stage's temp directory");
});

test("the extra paths come from this machine's machine.json alone, read at each stage start; no environment variable opens the home", () => {
  const { h, credentials } = home();
  const reads = () => stageReads({ home: h, env: { PENDULUM_LOCAL_READ: "~/notes" }, credentials, execPath: "/usr/bin/node" });
  assert.deepEqual(reads().named, [], "a variable a workflow, a repository variable or a shell could set names nothing");
  mkdirSync(dirname(machineFile(h)), { recursive: true });
  writeFileSync(machineFile(h), JSON.stringify({ stages: 2, read: ["~/notes"] }));
  assert.deepEqual(reads().named, [join(h, "notes")], "the next stage start reads the file again: no restart");
  writeFileSync(machineFile(h), JSON.stringify({ read: "~/notes" }));
  const bad = reads();
  assert.deepEqual(bad.named, []);
  assert.ok(bad.problem, "a `read` that is no list opens nothing and says so");
});

test("a toolchain folder is readable where it is found, but not one that holds the project or lies in a credential store; of GOPATH only its module cache and binaries", () => {
  const { h, cargo, credentials } = home();
  for (const d of ["src/proj", "pkg/mod", "bin"]) mkdirSync(join(h, "go", d), { recursive: true });
  mkdirSync(join(h, ".ssh", "nvm"));
  mkdirSync(join(h, "Library", "pnpm"), { recursive: true });
  const env = { NVM_DIR: join(h, ".ssh", "nvm") };
  assert.deepEqual(toolchainHomes(h, env, { credentials, off: [join(h, "go", "bin", "x")], platform: "linux" }), [cargo, join(h, "go", "pkg")]);
  assert.deepEqual(stageReads({ home: h, env, credentials, tools: [join(h, "node")], read: { entries: ["~/notes"] }, execPath: "/usr/bin/node", platform: "linux" }).all, [join(h, "node"), cargo, join(h, "go", "pkg"), join(h, "go", "bin"), join(h, "notes")]);
  assert.ok(toolchainHomes(h, env, { credentials, platform: "darwin" }).includes(join(h, "Library", "pnpm")), "macOS keeps pnpm's store under ~/Library");
});

test("a toolchain folder that is a link is allowed by its name; one kept outside the home is also named to its tool by its variable", () => {
  const { h, clone, credentials } = home();
  const disk = mkdtempSync(join(tmpdir(), "disk-"));
  mkdirSync(join(disk, "nvm"));
  symlinkSync(join(disk, "nvm"), join(h, ".nvm"));
  mkdirSync(join(h, "tools", "volta"), { recursive: true });
  symlinkSync(join(h, "tools", "volta"), join(h, ".volta"));
  symlinkSync(h, join(h, ".asdf"));
  const got = toolchainHomes(h, {}, { credentials: [], platform: "linux" });
  assert.deepEqual(got, [join(h, ".nvm"), join(h, ".volta"), join(h, "tools", "volta"), join(h, ".cargo")], "a link inside the home goes by where it leads too; one that leads to the home itself is not taken");
  assert.ok(srtSettings({ home: h, env: {}, credentials, clone, writable: [clone], readable: got, platform: "linux" }).filesystem.allowRead.includes(join(h, ".nvm")));
  assert.ok(!homeBut(h, got).some((p) => p === join(h, ".nvm") || p === join(h, "tools", "volta")), "Codex's sandbox leaves the link and its target");
  // srt on Linux binds nothing back at a name that leads out of the hidden home, so the stage's NVM_DIR says where it is.
  assert.deepEqual(toolchainMoved(h, {}, { credentials: [], platform: "linux" }), { NVM_DIR: realpathSync(join(disk, "nvm")) });
  assert.deepEqual(toolchainMoved(h, { NVM_DIR: join(h, ".nvm") }, { credentials: [], platform: "linux" }), {}, "a variable the shell already sets is left as it is");
});

/**
 * A second account's folder beside the default one, its skills, settings and sessions linked to the default's and one
 * file to a dotfiles folder: a person's layout, or what a stage's harness left there (nothing on disk tells them apart).
 */
function linkedAccount(h, harness) {
  const def = join(h, `.${harness}`);
  const own = join(h, `.${harness}-second`);
  for (const d of ["skills", "sessions"]) mkdirSync(join(def, d), { recursive: true });
  mkdirSync(own);
  for (const f of ["settings.json", "auth.json", ".credentials.json"]) writeFileSync(join(def, f), "{}");
  for (const n of ["skills", "settings.json", "sessions"]) symlinkSync(join(def, n), join(own, n));
  mkdirSync(join(h, "dotfiles"));
  writeFileSync(join(h, "dotfiles", "rules.md"), "");
  symlinkSync(join(h, "dotfiles", "rules.md"), join(own, "rules.md"));
  const env = harness === "claude" ? { CLAUDE_CONFIG_DIR: own } : { CODEX_HOME: own };
  return { def, own, env, credentials: credentialPaths(h, env, { own: stageLogin(harness, env, h) }) };
}
const under = (d) => (p) => p === d || p.startsWith(`${d}/`);

for (const harness of ["claude", "codex"]) {
  test(`the outer sandbox follows no link at the top of a second ${harness} account's folder, and its own sessions linked into the first account's stay denied`, () => {
    const { h } = home();
    const { def, env, credentials } = linkedAccount(h, harness);
    const fs = harnessOuterSettings({ harness, home: h, env, credentials }).filesystem;
    assert.ok(!fs.allowRead.some(under(def)), "a same-name link into the default folder opens nothing: the harness could plant one");
    assert.ok(!fs.allowRead.some(under(join(h, "dotfiles"))));
    assert.ok(fs.denyRead.some((d) => under(d)(join(def, "sessions"))), "what bears the first account's login is no path of the stage's own login, whatever links to it");
  });
}

test("a link's target opens only where machine.json's `read` names it, never one that bears a login; doctor fails that entry and suggests no line for the links", () => {
  const { h } = home();
  const { def, own, env, credentials } = linkedAccount(h, "claude");
  mkdirSync(dirname(machineFile(h)), { recursive: true });
  writeFileSync(machineFile(h), JSON.stringify({ read: ["~/.claude/skills", "~/.claude/sessions"] }));
  const reads = stageReads({ home: h, env, credentials, execPath: "/usr/bin/node" });
  const fs = harnessOuterSettings({ harness: "claude", home: h, env, credentials, readable: reads.all }).filesystem;
  assert.ok(fs.allowRead.includes(join(def, "skills")), "the person's entry opens it");
  assert.ok(!fs.allowRead.some(under(join(def, "sessions"))) && fs.denyRead.includes(join(def, "sessions")), "a login-bearing target stays closed though `read` names it");
  // The links the harness cannot read, by value: the opened one is gone from the list, the login-bearing one never leaves it.
  assert.deepEqual(harnessHiddenLinks("claude", env, h, { reads: reads.all, credentials }).map((l) => [l.link, l.real, l.store]), [
    [join(own, "rules.md"), join(h, "dotfiles", "rules.md"), null],
    [join(own, "sessions"), join(def, "sessions"), join(def, "sessions")],
    [join(own, "settings.json"), join(def, "settings.json"), null],
  ]);
  const rows = homeReadRows({ checkout: join(h, "work", "proj"), home: h, env: { PATH: "/usr/bin" }, harness: "claude", loginEnv: env });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["home reads", "PASS"], ["home reads: machine.json", "FAIL"], ["home reads: links", "PASS"]]);
  assert.ok(!rows[2].fix, "a stage needs none of the links: said, with nothing to add to `read`");
});

test("a name of the stage's own login that is a link out of its folder is not its own: the credential store it leads to stays denied to the harness", () => {
  const { h, cargo } = home();
  const own = join(h, ".claude-second");
  mkdirSync(own);
  symlinkSync(join(cargo, "credentials.toml"), join(own, ".claude.json.backup.9"));
  const env = { CLAUDE_CONFIG_DIR: own };
  const fs = harnessOuterSettings({ harness: "claude", home: h, env, credentials: credentialPaths(h, env, { own: stageLogin("claude", env, h) }), readable: [cargo] }).filesystem;
  for (const p of [join(cargo, "credentials.toml"), join(own, ".claude.json.backup.9")]) assert.ok(fs.denyRead.includes(p), p);
  assert.ok(!fs.denyRead.includes(join(own, ".credentials.json")), "its own login file, no link, is the harness's to read");
});

/** An executable file at `p` with `text`. */
function exe(p, text = "") {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
  chmodSync(p, 0o755);
  return p;
}

test("a node whose install prefix is ~/.local opens that binary and its modules alone, not the folder above a credential store", () => {
  const { h } = home();
  const node = exe(join(h, ".local", "bin", "node"));
  mkdirSync(join(h, ".local", "lib", "node_modules", "npm"), { recursive: true });
  mkdirSync(join(h, ".local", "share", "com.vercel.cli"), { recursive: true });
  const credentials = [join(h, ".local", "share", "com.vercel.cli")];
  assert.deepEqual(sandboxOwnReads({ home: h, env: { PATH: "" }, execPath: node, credentials }), [node, join(h, ".local", "lib", "node_modules")]);
  const own = exe(join(h, "opt", "node-24", "bin", "node"));
  assert.deepEqual(sandboxOwnReads({ home: h, env: { PATH: "" }, execPath: own, credentials }), [join(h, "opt", "node-24")], "a prefix of its own goes whole");
  assert.deepEqual(sandboxOwnReads({ home: h, env: { PATH: "" }, execPath: own, credentials, off: [join(h, "opt")] }), [], "nothing in what a sandbox may write");
});

test("the sandbox runtime's package is read from the last node_modules on its path, and fenced like a tool", () => {
  const { h } = home();
  const cli = exe(join(h, "g", "node_modules", "wrapper", "node_modules", "@scope", "srt", "dist", "cli.js"), "#!/usr/bin/env node\n");
  symlinkSync(cli, join(mkdtempSync(join(tmpdir(), "bin-")), "srt"));
  assert.equal(cliInstall(cli), join(h, "g", "node_modules", "wrapper", "node_modules", "@scope"), "the nested package's own scope, not the package that holds it");
  const bin = join(h, "bin");
  mkdirSync(bin);
  symlinkSync(cli, join(bin, "srt"));
  assert.deepEqual(sandboxOwnReads({ home: h, env: { PATH: bin }, execPath: "/usr/bin/node", credentials: [] }), [cliInstall(cli)]);
  assert.deepEqual(sandboxOwnReads({ home: h, env: { PATH: bin }, execPath: "/usr/bin/node", credentials: [join(h, "g", "node_modules", "wrapper", "node_modules", "@scope", "other", "token")] }), [realpathSync(cli)], "a scope that holds a credential store: the file alone");
});

test("a harness is started through a link no sandbox can write; a script harness gets the node running Pendulum beside it", () => {
  const { h, usage } = home();
  const bin = join(h, ".local", "bin");
  const script = exe(join(h, "npm", "lib", "node_modules", "@vendor", "cli", "index.js"), "#!/usr/bin/env node\n");
  mkdirSync(bin, { recursive: true });
  symlinkSync(script, join(bin, "copilot"));
  const binary = exe(join(h, ".local", "share", "claude", "versions", "2.0"), "\x7fELF");
  symlinkSync(binary, join(bin, "claude"));
  const node = exe(join(h, "opt", "node", "bin", "node"));
  const opts = { env: { PATH: bin }, home: h, execPath: node, credentials: [join(h, ".ssh")] };
  const a = harnessLinks("copilot", join(usage, "hb-a"), opts);
  assert.equal(readlinkSync(join(a.dir, "copilot")), script);
  assert.equal(readlinkSync(join(a.dir, "node")), node);
  assert.deepEqual(a.reads, [join(h, "npm", "lib", "node_modules", "@vendor"), join(h, "opt", "node")]);
  const b = harnessLinks("claude", join(usage, "hb-b"), opts);
  assert.equal(readlinkSync(join(b.dir, "claude")), binary);
  assert.deepEqual(b.reads, [binary], "a binary of its own: no node, and the file alone");
  assert.equal(harnessLinks("codex", join(usage, "hb-c"), opts), null, "not on PATH");
  assert.deepEqual(harnessLinks("claude", join(usage, "hb-d"), { ...opts, credentials: [join(h, ".local", "share", "claude")] }).reads, [], "an install inside a credential store is not opened here (harnessInstall keeps a release readable)");
});

test("Pendulum's own commands get the stage's resolved tools first on PATH", () => {
  const sandbox = JSON.stringify({ addDirs: [], clone: "/c", lead: ["/h/.nvm/v24/bin", "/u/toolbin"] });
  const [, args] = BACKENDS.local.sandbox.command(["npm", "test"], { PENDULUM_LOCAL_SRT: "/s.json", PENDULUM_LOCAL_SANDBOX: sandbox, PATH: "/h/.nvm/shims:/usr/bin" }, { platform: "linux" });
  assert.deepEqual(args.slice(0, 6), ["-s", "/s.json", "--", "env", "PATH=/h/.nvm/v24/bin:/u/toolbin:/h/.nvm/shims:/usr/bin", "npm"]);
});

test("a Codex stage's tools are resolved as Claude Code's and Copilot's are, on macOS too", () => {
  const { h, clone, usage } = home();
  const node = exe(join(h, ".nvm", "versions", "node", "v24", "bin", "node"));
  const path = dirname(node);
  for (const os of ["linux", "darwin"]) {
    const got = localTools({ harness: "codex", clone, path, off: [], usageDir: usage, os, home: h });
    assert.deepEqual([got.lead, got.readable], [[path], [join(h, ".nvm", "versions", "node", "v24")]], os);
  }
  assert.deepEqual(localTools({ harness: "codex", clone, path, off: [], usageDir: usage, os: "win32", home: h }).lead, []);
});

test("a script named node gives way to the binary it launched", () => {
  const { h } = home();
  const shim = exe(join(h, "bin", "node"), "#!/bin/sh\n");
  const execPath = exe(join(h, "install", "bin", "node"));
  assert.equal(localToolchain({ path: dirname(shim), home: h, execPath }).toolchain.node, execPath);
});

test("local commands use the newest installed match by the binary's version when PATH misses", () => {
  const { h, clone, usage } = home();
  const env = { HOME: h, PATH: join(h, "bin"), MISE_DATA_DIR: join(h, "mise") };
  const node = (dir, version) => exe(join(dir, "node"), version);
  node(env.PATH, "v24.0.0");
  node(join(h, ".nvm/versions/node/v26.9.0/bin"), "v26.9.0");
  const best = node(join(env.MISE_DATA_DIR, "installs/node/current/bin"), "v26.10.0");
  node(join(env.MISE_DATA_DIR, "installs/node/26/bin"), "v27.0.0");
  const selection = localNode({ checkout: clone, env, range: "^26", run: (bin) => readFileSync(bin, "utf8") });
  const tools = localTools({ harness: "codex", clone, env, selection, usageDir: usage });
  assert.equal(tools.lead[0], dirname(best));
  assert.equal(tools.probe.node, best);
});

test("a switched Node borrows Corepack only for a command that can run it", () => {
  const { h, clone, usage } = home();
  const env = { HOME: h, PATH: join(h, "bin") };
  const major = Number(process.versions.node.split(".")[0]) + 1;
  const chosen = exe(join(h, ".nvm/versions/node/current/bin/node"), `#!/bin/sh\necho v${major}.0.0\n`);
  const corepack = exe(join(env.PATH, "corepack"), "#!/bin/sh\nexit 1\n");
  symlinkSync(process.execPath, join(env.PATH, "node"));
  const stage = (install) => localTools({ harness: "codex", clone, env, range: String(major), commands: { install }, usageDir: usage });
  assert.equal(stage("corepack pnpm install").probe.tools, undefined);
  exe(corepack, `#!/bin/sh\n[ "$(command -v node)" = "${chosen}" ]\n`);
  assert.equal(stage("npm ci").probe.tools, undefined);
  const link = stage("corepack pnpm install").probe.tools?.[0];
  assert.equal(link && readlinkSync(link), corepack);
});

test("#1886: a system node first on PATH leads the stage's commands, before the node its harness runs on", (t) => {
  const path = ["/usr/bin", "/bin"].find((d) => existsSync(join(d, "node")));
  if (!path) return t.skip("no system node here");
  const { h, clone, usage } = home();
  const { lead } = localTools({ harness: "codex", clone, path, off: [], usageDir: usage, os: "linux", home: h });
  assert.equal(realpathSync(join(lead[0], "node")), realpathSync(join(path, "node")));
});

test("Codex's profile with the home hidden is refused by name where Linux would not pass it as one argument", () => {
  const { h, clone, credentials } = home();
  for (let i = 0; i < 1400; i += 1) writeFileSync(join(h, `${String(i).padStart(4, "0")}-${"n".repeat(80)}`), "");
  const config = (platform) => codexLocalConfig({ home: h, env: { PATH: "" }, clone, credentials, secrets: credentials, homeRead: [], exists: () => false, platform });
  assert.throws(() => config("linux"), /one argument/);
  assert.ok(config("darwin").length > 0, "macOS has no limit per argument");
});

test("doctor says what a stage reads under the home, and fails a `read` entry that names a credential store, and names a PATH folder stages cannot see", () => {
  const { h } = home();
  mkdirSync(join(h, "bin"));
  mkdirSync(dirname(machineFile(h)), { recursive: true });
  writeFileSync(machineFile(h), JSON.stringify({ read: ["~/notes", "~/.ssh"] }));
  const rows = homeReadRows({ checkout: join(h, "work", "proj"), home: h, env: { PATH: `${join(h, "bin")}:${join(h, ".cargo", "bin")}:${join(h, "notes")}:/usr/bin` } });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["home reads", "PASS"], ["home reads: machine.json", "FAIL"], ["home reads: PATH", "WARN"]]);
  assert.ok(rows[2].detail.includes("~/bin") && !rows[2].detail.includes(".cargo") && !rows[2].detail.includes("notes"), "only the folder no rule opens");
});

const onPath = (bin) => spawnSync("sh", ["-c", `command -v ${bin}`]).status === 0;

test("in srt a command still marks its start and runs with the home hidden: its sandbox reads the directory the mark is in", { skip: process.platform !== "linux" || !onPath("srt") || !onPath("bwrap") }, () => {
  const { h, ws, clone, usage, credentials } = home();
  const file = join(ws, ".sandbox", "srt.json");
  const starts = startMarkDir(file);
  mkdirSync(starts, { recursive: true });
  writeFileSync(file, JSON.stringify(srtSettings({ home: h, env: {}, credentials, clone, writable: [clone], readable: [usage, starts], domains: [] })));
  const [cmd, args] = BACKENDS.local.sandbox.command(["echo", "ran"], { PENDULUM_LOCAL_SRT: file, PENDULUM_LOCAL_SANDBOX: JSON.stringify({ addDirs: [], clone }) }, { platform: "linux" });
  assert.equal(args[SANDBOX_START].dir, starts, "the launch marks its start where the sandbox was let read");
  const fifo = startFifo(starts);
  const r = spawnSync(cmd, markedArgs(args, fifo.path), { cwd: clone, encoding: "utf8" });
  assert.deepEqual([r.stdout.trim(), fifo.started()], ["ran", true], r.stderr);
});

test("#1425: the transcript record serve hands a Claude Code stage reaches its launch, which links and checks the folder with it", () => {
  const t = claudeTranscript("/w/repo", "/w/claude-project", { CLAUDE_CONFIG_DIR: "/h/.claude-second" }, "/h");
  const got = localSandbox({ PENDULUM_LOCAL_SANDBOX: JSON.stringify({ transcript: t }) }).transcript;
  assert.deepEqual(got, t);
  assert.deepEqual(transcriptLaunch(got, ["claude"]).slice(-5), [t.made, t.to, t.name, t.path, "claude"]);
});

test("in srt Claude Code's transcript folder is reached through a `projects` linked into the hidden home, and with no folder to link the harness is not started", { skip: process.platform !== "linux" || !onPath("srt") || !onPath("bwrap") }, () => {
  const { h, ws, clone } = home();
  const [def, own, project] = [join(h, ".claude"), join(h, ".claude-second"), join(ws, "claude-project")];
  mkdirSync(join(def, "projects"), { recursive: true });
  mkdirSync(own);
  symlinkSync(join(def, "projects"), join(own, "projects"));
  const env = { CLAUDE_CONFIG_DIR: own };
  const projectDir = claudeProjectLink(clone, project, env, h);
  const file = join(ws, "outer.json");
  writeFileSync(file, JSON.stringify(harnessOuterSettings({ harness: "claude", domains: [], home: h, env, credentials: credentialPaths(h, env, { own: stageLogin("claude", env, h) }), writable: [clone], clone, projectDir })));
  const run = (t) => spawnSync("srt", ["-s", file, "--", ...transcriptLaunch(t, ["sh", "-c", 'echo turn > "$0/t.jsonl"', t.path])], { cwd: clone, encoding: "utf8" });
  // As the harness's process gets it (#1425): through the stage's PENDULUM_LOCAL_SANDBOX, whose reader once dropped it.
  const linked = localSandbox({ PENDULUM_LOCAL_SANDBOX: JSON.stringify({ transcript: claudeTranscript(clone, projectDir, env, h) }) }).transcript;
  assert.equal(run(linked).status, 0);
  assert.equal(readFileSync(join(project, "t.jsonl"), "utf8"), "turn\n", "written where the next pass resumes from");
  assert.equal(run(claudeTranscript(clone, null, env, h)).status, TRANSCRIPT_EXIT, "a transcript that would be lost starts nothing");
});
