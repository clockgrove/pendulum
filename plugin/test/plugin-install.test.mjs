import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { installPlugin } from "../scripts/lib/checkout.mjs";

const put = (root, file, text) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const plugin = (skills) => {
  const root = mkdtempSync(join(tmpdir(), "plugin-"));
  for (const [file, text] of Object.entries(skills)) put(root, join("skills", file), text);
  return root;
};

test("#1234 a reused clone gets this release's skills whole over an older Pendulum's copies; what the repository tracks stays its own", async () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const clone = mkdtempSync(join(tmpdir(), "clone-"));
  const git = (...a) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env });
  git("init", "-q", "-b", "main");
  put(clone, ".agents/skills/pendulum-plan/SKILL.md", "the repository's plan\n");
  put(clone, ".agents/skills/tutor/SKILL.md", "tutor 1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  // The clone as an older Pendulum left it.
  await installPlugin(clone, plugin({ "pendulum-deliver-pr/SKILL.md": "rebase\n", "pendulum-deliver-pr/old.md": "old\n", "pendulum-gone/SKILL.md": "gone\n", "pendulum-plan/SKILL.md": "plugin plan\n" }), { harness: "claude", env });
  assert.equal(readFileSync(join(clone, ".agents/skills/pendulum-deliver-pr/SKILL.md"), "utf8"), "rebase\n");
  put(clone, ".agents/skills/tutor/SKILL.md", "tutor 2\n");
  git("commit", "-q", "-am", "tutor 2");

  await installPlugin(clone, plugin({ "pendulum-deliver-pr/SKILL.md": "never rebase\n", "pendulum-plan/SKILL.md": "plugin plan\n" }), { harness: "claude", env });
  for (const dir of [".agents/skills", ".claude/skills"]) {
    assert.equal(readFileSync(join(clone, dir, "pendulum-deliver-pr/SKILL.md"), "utf8"), "never rebase\n");
    assert.equal(existsSync(join(clone, dir, "pendulum-deliver-pr/old.md")), false);
    assert.equal(existsSync(join(clone, dir, "pendulum-gone")), false);
    // The tracked override, in .claude/skills by the mirror.
    assert.equal(readFileSync(join(clone, dir, "pendulum-plan/SKILL.md"), "utf8"), "the repository's plan\n");
  }
  assert.equal(readFileSync(join(clone, ".claude/skills/tutor/SKILL.md"), "utf8"), "tutor 2\n");
  assert.equal(git("status", "--porcelain"), "");
});

test("#1234 local mode: a second install replaces the agent files srt write-protects below its start directory, so it starts outside the clone", async () => {
  const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const root = realpathSync(mkdtempSync(join(tmpdir(), "srt-")));
  const [clone, bin, stageTmp] = ["clone", "bin", "tmp"].map((d) => join(root, d));
  for (const d of [bin, stageTmp]) mkdirSync(d);
  // Nothing of Pendulum's starts a sandbox in this test's own directory.
  process.chdir(root);
  execFileSync("git", ["init", "-q", "-b", "main", clone]);
  execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"], { env: { ...process.env, ...quiet } });
  // srt stands where local mode's sandbox would: .claude/agents below the directory it starts in is read-only to what it runs (local.mjs SRT_PROTECTED).
  writeFileSync(join(bin, "srt"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nd=.claude/agents; [ -d "$d" ] && chmod a-w "$d" || d=\n"$@"; rc=$?\n[ -n "$d" ] && chmod u+w "$d"\nexit $rc\n', { mode: 0o755 });
  const env = { ...process.env, ...quiet, PATH: `${bin}:${process.env.PATH}`, TMPDIR: stageTmp, PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SRT_GIT: join(bin, "none.json"), PENDULUM_LOCAL_SANDBOX: JSON.stringify({ clone, claudeDir: join(root, "claude-plugin") }) };
  const agents = (text) => {
    const p = plugin({ "pendulum-deliver-pr/SKILL.md": `${text}\n` });
    put(p, "agents/claude/reviewer.md", `---\nname: reviewer\n---\n${text}\n`);
    return p;
  };
  await installPlugin(clone, agents("rebase"), { harness: "claude", env });
  await installPlugin(clone, agents("never rebase"), { harness: "claude", env });
  assert.equal(readFileSync(join(clone, ".claude/agents/reviewer.md"), "utf8"), "---\nname: reviewer\n---\nnever rebase\n");
  assert.equal(readFileSync(join(clone, ".claude/skills/pendulum-deliver-pr/SKILL.md"), "utf8"), "never rebase\n");
});

test("#1234 a linked worktree (its .git a file) gets the plugin, git-excluded", async () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const main = mkdtempSync(join(tmpdir(), "main-"));
  const tree = join(mkdtempSync(join(tmpdir(), "tree-")), "wt");
  const git = (cwd, ...a) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env });
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "base");
  git(main, "worktree", "add", "-q", "--detach", tree);
  const written = await installPlugin(tree, plugin({ "pendulum-deliver-pr/SKILL.md": "never rebase\n" }), { env });
  assert.deepEqual(written, [".agents/skills/pendulum-deliver-pr", ".claude/skills/pendulum-deliver-pr"]);
  // Untracked and not listed: excluded, by the repository's own info/exclude (a linked worktree has no .git/info of its own).
  assert.equal(git(tree, "status", "--porcelain"), "");
});
