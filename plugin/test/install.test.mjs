import "./temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { installCheck, installDeps, installIntact, repairEnd, sh } from "../scripts/lib/checkout.mjs";
import { installEnd } from "../scripts/lib/continue.mjs";
import { scrubbedEnv } from "../scripts/lib/harness.mjs";
import { setAgent, sudoEnv } from "../scripts/lib/proc.mjs";

// A checkout whose package.json needs `typescript` (bin tsc). `install` is a shell script standing in for the package
// manager: the first run leaves the package's bin out (an interrupted or partial install), later runs per `heals`.
const fixture = ({ heals }) => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  const checkout = join(dir, "repo");
  mkdirSync(checkout);
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "app", devDependencies: { typescript: "7.0.2" } }));
  const runs = join(dir, "runs");
  const script = join(dir, "install.sh");
  writeFileSync(
    script,
    [
      "set -e",
      `echo run >> ${runs}`,
      "mkdir -p node_modules/typescript/bin node_modules/.pnpm-store",
      `echo '{"name":"typescript","bin":{"tsc":"bin/tsc"}}' > node_modules/typescript/package.json`,
      `if [ "$(wc -l < ${runs})" -gt 1 ] && [ ${heals ? 1 : 0} = 1 ]; then echo '#!/usr/bin/env node' > node_modules/typescript/bin/tsc; fi`,
    ].join("\n"),
  );
  const env = { ...process.env, pnpm_config_store_dir: join(checkout, "node_modules", ".pnpm-store") };
  return { checkout, command: `bash ${script}`, env, runs };
};

test("install: still incomplete after the reinstall, it fails as infrastructure naming the missing path, never as a validation result", async () => {
  const f = fixture({ heals: false });
  const r = await installDeps(f.checkout, f.command, { env: f.env });
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["node_modules/typescript/bin/tsc"]);
  assert.match(r.reason, /^install failed \(infrastructure, not a validation result; validation did not run\)/);
  assert.match(r.reason, /again after a clean reinstall/);
});

// A checkout whose biome shim names `target` (a worktree's copy, the worktree since removed), and an install that stands
// in for pnpm on an up-to-date lockfile: the package is linked, and a shim already there is kept.
const poisoned = (target) => {
  const dir = mkdtempSync(join(tmpdir(), "install-"));
  const checkout = join(dir, "repo");
  mkdirSync(join(checkout, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(checkout, "node_modules", "biome", "bin"), { recursive: true });
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "app", devDependencies: { biome: "2.6.10" } }));
  writeFileSync(join(checkout, "node_modules", "biome", "package.json"), JSON.stringify({ name: "biome", bin: { biome: "bin/biome" } }));
  writeFileSync(join(checkout, "node_modules", "biome", "bin", "biome"), "#!/usr/bin/env node\n");
  writeFileSync(join(checkout, "node_modules", ".bin", "biome"), `#!/bin/sh\n# cmd-shim-target=${target(dir, checkout)}\n`);
  const script = join(dir, "install.sh");
  writeFileSync(
    script,
    [
      "set -e",
      "mkdir -p node_modules/biome/bin node_modules/.bin node_modules/.pnpm-store",
      `echo '{"name":"biome","bin":{"biome":"bin/biome"}}' > node_modules/biome/package.json`,
      "echo '#!/usr/bin/env node' > node_modules/biome/bin/biome",
      `[ -e node_modules/.bin/biome ] || printf '#!/bin/sh\\n# cmd-shim-target=%s\\n' "$PWD/node_modules/biome/bin/biome" > node_modules/.bin/biome`,
    ].join("\n"),
  );
  return { checkout, command: `bash ${script}`, opts: { env: { ...process.env, pnpm_config_store_dir: join(checkout, "node_modules", ".pnpm-store") } } };
};

test("#1411 clockgrove: a pnpm shim left naming a removed item worktree is reinstalled clean before validation, as install alone keeps it", async () => {
  const p = poisoned((dir) => join(dir, "i9", "node_modules", "biome", "bin", "biome"));
  assert.equal((await installIntact(p.checkout, p.command, p.opts)).repaired, true);
  // Whole now: read again, nothing to repair.
  assert.deepEqual(await installIntact(p.checkout, p.command, p.opts), { ok: true });
});

test("#1411: a shim naming a removed worktree inside the checkout (.claude/worktrees) is a gap too", async () => {
  const p = poisoned((dir, checkout) => join(checkout, ".claude", "worktrees", "x", "node_modules", "biome", "bin", "biome"));
  assert.equal((await installIntact(p.checkout, p.command, p.opts)).repaired, true);
});

test("installIntact: a shim naming another dependency's file its skipped install script makes is no gap", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "install-"));
  const put = (f, text) => (mkdirSync(join(checkout, f, ".."), { recursive: true }), writeFileSync(join(checkout, f), text));
  put("package.json", JSON.stringify({ name: "app", devDependencies: { tool: "1.0.0", native: "1.0.0" } }));
  put("node_modules/tool/package.json", JSON.stringify({ name: "tool", bin: { x: "bin/x" } }));
  put("node_modules/tool/bin/x", "#!/usr/bin/env node\n");
  // The bin both declare: the shim names native's, which its postinstall (skipped under --ignore-scripts) would write.
  put("node_modules/native/package.json", JSON.stringify({ name: "native", bin: { x: "bin/x" }, scripts: { postinstall: "node build.js" } }));
  put("node_modules/.bin/x", "#!/bin/sh\n# cmd-shim-target=../native/bin/x\n");
  // An install that fails: run only if the check found a gap.
  assert.deepEqual(await installIntact(checkout, "exit 1", { env: process.env }), { ok: true });
});

test("repairEnd: a repair install that exits non-zero validates on only on a continued stage, as installEnd's rule; else it Blocks", () => {
  const failed = { ok: false, reason: "install failed", code: 1 };
  assert.equal(repairEnd(failed, { continued: true }).proceed, true);
  assert.equal(repairEnd(failed).proceed, undefined);
  // Exited 0 and still incomplete: no dependency change explains it.
  assert.equal(repairEnd({ ...failed, code: 0 }, { continued: true }).proceed, undefined);
});

test("#1499: an install that fails on the branch's own tree while Pendulum's merge of the default branch waits for its conflict pass runs again on that merge, not Blocked", () => {
  const failed = { ok: false, reason: "install failed", code: 1 };
  assert.deepEqual(installEnd(failed, { continued: false, command: "pnpm install", merging: true }), { later: true });
});

test("installIntact: on a continued stage an install that exits non-zero runs once and leaves the kept install as it is", async () => {
  const p = poisoned((dir) => join(dir, "i9", "node_modules", "biome", "bin", "biome"));
  const r = await installIntact(p.checkout, "exit 1", { ...p.opts, continued: true });
  assert.equal(r.proceed, true);
  // Nothing cleared: the linked package is still there.
  assert.equal(existsSync(join(p.checkout, "node_modules", "biome", "package.json")), true);
});

test("#909: on a runner the review stage installs nothing until a step that runs the repository's code waits for it", async () => {
  const { lazyInstall } = await import("../scripts/review.mjs");
  let runs = 0;
  const installed = lazyInstall(async () => ((runs += 1), { ok: true }));
  assert.equal(runs, 0);
  await installed();
  assert.equal(runs, 1);
});

test("#909: an install started beside the reviewer and never needed is stopped at the stage's end", async () => {
  const { lazyInstall } = await import("../scripts/review.mjs");
  let signal = null;
  const installed = lazyInstall(async (s) => ((signal = s), { ok: true }), { beside: true });
  installed.stop();
  assert.equal(signal.aborted, true);
});

const asRunnerAgent = async (fn) => {
  setAgent({ user: "pendulum-agent", home: "/nonexistent/agent", tmp: "/nonexistent/agent/tmp", allow: new Set(), launcher: "namespace" });
  try {
    return await fn();
  } finally {
    setAgent(null);
  }
};

test("#1601: in the environment a runner's agent gets, the install check finds a broken package and its clear empties node_modules", async () => {
  const f = fixture({ heals: false });
  spawnSync("bash", ["-c", f.command], { cwd: f.checkout });
  // The runner's own launch line and the environment its sudo starts with; only sudo and the namespace are left out.
  const run = (mode) =>
    asRunnerAgent(() => {
      const { command, extraEnv } = installCheck(mode);
      const env = scrubbedEnv(f.env, extraEnv);
      const [, args] = BACKENDS.actions.sandbox.command(["bash", "-c", command], env);
      return spawnSync("bash", args.slice(args.lastIndexOf("bash") + 1), { cwd: f.checkout, env: { ...sudoEnv(args, env), PATH: process.env.PATH }, encoding: "utf8" });
    });
  const checked = await run("check");
  assert.equal(checked.status, 3, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), { missing: ["node_modules/typescript/bin/tsc"] });
  assert.equal((await run("clear")).status, 0);
  assert.equal(existsSync(join(f.checkout, "node_modules", "typescript")), false);
});

test("#1601: a name Pendulum hands a command that a runner's agent would not get stops the command before it starts", async () => {
  const e = await asRunnerAgent(() => sh("/nonexistent/agent/repo", "true", { extraEnv: { PENDULUM_UNLISTED: "1", GITHUB_SHA: "a" }, reap: false }).then(() => null, (x) => x));
  assert.deepEqual(e?.dropped, ["PENDULUM_UNLISTED"]);
});
