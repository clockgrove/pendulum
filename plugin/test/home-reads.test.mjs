import "./temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cliInstall, codexLocalConfig, credentialPaths, harnessLinks, harnessOuterSettings, hiddenHome, homeBut, localReads, sandboxOwnReads, srtSettings, startMarkDir, stageLogin, stageReads, toolchainHomes, toolchainMoved } from "../scripts/lib/local.mjs";
import { localTools } from "../scripts/lib/copilot-runner.mjs";
import { machineFile } from "../scripts/lib/machine.mjs";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { SANDBOX_START, markedArgs, startFifo } from "../scripts/lib/proc.mjs";
import { homeReadRows } from "../scripts/doctor.mjs";

// #1370: every local sandbox hides the home directory and allow-lists what a stage reads under it, where it used to
// deny a fixed list of credential stores and leave the rest of the home readable. The decisions, on plain values.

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

/** A second account's folder beside the default one, its settings and skills linked to the default's, as credentialPaths' layout has it. */
function linkedAccount(h, harness) {
  const def = join(h, `.${harness}`);
  const own = join(h, `.${harness}-second`);
  mkdirSync(join(def, "skills"), { recursive: true });
  mkdirSync(own);
  for (const f of ["settings.json", "auth.json", ".credentials.json"]) writeFileSync(join(def, f), "{}");
  for (const n of ["skills", "settings.json"]) symlinkSync(join(def, n), join(own, n));
  mkdirSync(join(h, "dotfiles"));
  writeFileSync(join(h, "dotfiles", "rules.md"), "");
  symlinkSync(join(h, "dotfiles", "rules.md"), join(own, "rules.md"));
  const env = harness === "claude" ? { CLAUDE_CONFIG_DIR: own } : { CODEX_HOME: own };
  return { def, own, env, credentials: credentialPaths(h, env, { own: stageLogin(harness, env, h) }) };
}

for (const [harness, login] of [["claude", ".credentials.json"], ["codex", "auth.json"]]) {
  test(`the outer sandbox reads what the top-level links of a second ${harness} account's folder lead to, never the first account's login`, () => {
    const { h } = home();
    const { def, env, credentials } = linkedAccount(h, harness);
    const fs = harnessOuterSettings({ harness, home: h, env, credentials }).filesystem;
    for (const p of [join(def, "skills"), join(def, "settings.json")]) assert.ok(fs.allowRead.includes(p), `${p} would dangle with the home hidden`);
    assert.ok(!fs.allowRead.some((p) => p === join(h, "dotfiles") || p.startsWith(`${join(h, "dotfiles")}/`)), "a link to anywhere but the same name in the default folder opens nothing: the harness could plant one");
    assert.ok(fs.denyRead.includes(join(def, login)), "the default account's login stays denied beside what is shared");
    assert.ok(!fs.allowRead.some((p) => p === def || p === join(def, login)));
    assert.ok(!fs.allowWrite.some((p) => p === def || p.startsWith(`${def}/`)), "shared, not writable");
  });
}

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

test("Codex's profile with the home hidden is refused by name where Linux would not pass it as one argument", () => {
  const { h, clone, credentials } = home();
  for (let i = 0; i < 1400; i += 1) writeFileSync(join(h, `${String(i).padStart(4, "0")}-${"n".repeat(80)}`), "");
  const config = (platform) => codexLocalConfig({ home: h, env: { PATH: "" }, clone, credentials, secrets: credentials, homeRead: [], exists: () => false, platform });
  assert.throws(() => config("linux"), /one argument/);
  assert.ok(config("darwin").length > 0, "macOS has no limit per argument");
});

test("doctor says what a stage reads under the home, and names a `read` entry that is not opened and a PATH folder stages cannot see", () => {
  const { h } = home();
  mkdirSync(join(h, "bin"));
  mkdirSync(dirname(machineFile(h)), { recursive: true });
  writeFileSync(machineFile(h), JSON.stringify({ read: ["~/notes", "~/.ssh"] }));
  const rows = homeReadRows({ checkout: join(h, "work", "proj"), home: h, env: { PATH: `${join(h, "bin")}:${join(h, ".cargo", "bin")}:${join(h, "notes")}:/usr/bin` } });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["home reads", "PASS"], ["home reads: machine.json", "WARN"], ["home reads: PATH", "WARN"]]);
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
