import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
