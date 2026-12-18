import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LOCAL_READ_ENV, codexLocalConfig, harnessOuterSettings, hiddenHome, homeBut, localReads, srtSettings, stageReads, toolchainHomes } from "../scripts/lib/local.mjs";
import { HOST_ONLY, servedSettings } from "../scripts/local.mjs";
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

test("PENDULUM_LOCAL_READ opens a path inside the home, never a credential store, the home itself or a path outside it", () => {
  const { h, credentials } = home();
  const got = localReads(`~/notes:${join(h, ".ssh", "id")}:~:/etc:notes:~/absent:${join(h, ".cargo")}`, { home: h, credentials });
  assert.deepEqual(got.paths, [join(h, "notes"), join(h, ".cargo")], "a folder above a credential file is taken: the file stays denied inside it");
  assert.deepEqual(got.dropped.map((d) => d.entry), [join(h, ".ssh", "id"), "~", "/etc", "notes", "~/absent"]);
});

test("PENDULUM_LOCAL_READ is this shell's alone: the workflow's or a variable's value never reaches a stage, nor does the shell's", () => {
  assert.ok(HOST_ONLY.includes(LOCAL_READ_ENV));
  assert.equal(servedSettings({ [LOCAL_READ_ENV]: "~/from-the-workflow" }, {})[LOCAL_READ_ENV], undefined);
  assert.equal(servedSettings({}, { [LOCAL_READ_ENV]: "~/from-the-shell" })[LOCAL_READ_ENV], undefined);
});

test("a toolchain folder is readable where it is found, but not one that holds the project or lies in a credential store", () => {
  const { h, cargo, credentials } = home();
  mkdirSync(join(h, "go", "src", "proj"), { recursive: true });
  mkdirSync(join(h, ".ssh", "nvm"));
  const env = { NVM_DIR: join(h, ".ssh", "nvm") };
  assert.deepEqual(toolchainHomes(h, env, { credentials, off: [join(h, "go", "src", "proj")] }), [cargo]);
  assert.deepEqual(stageReads({ home: h, env, credentials, tools: [join(h, "node")], setting: "~/notes", execPath: "/usr/bin/node" }).all, [join(h, "node"), cargo, join(h, "go"), join(h, "notes")]);
});

test("doctor says what a stage reads under the home, and names a PENDULUM_LOCAL_READ entry that is not opened", () => {
  const { h } = home();
  const rows = homeReadRows({ checkout: join(h, "work", "proj"), home: h, env: { [LOCAL_READ_ENV]: "~/notes:~/.ssh" } });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["home reads", "PASS"], [LOCAL_READ_ENV, "WARN"]]);
});
