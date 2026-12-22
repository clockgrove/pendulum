// bench/skills.mjs --check, the CI gate: a SKILL.md over the one-page cap fails it. Runs the real script on an invented
// plugin tree.
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LISTED_CHARS, skillRules, skillSet } from "../skills.mjs";

const SCRIPT = join(import.meta.dirname, "..", "skills.mjs");
const skills = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

function tree(skillText) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-bench-skills-"));
  mkdirSync(join(dir, "plugin", "skills", "demo"), { recursive: true });
  writeFileSync(join(dir, "plugin", "skills", "demo", "SKILL.md"), skillText);
  return { dir, args: ["--plugin", join(dir, "plugin"), "--out", join(dir, "skills.json")] };
}

test("--check still enforces the one-page cap", () => {
  const { args } = tree(`---\nname: demo\n---\n${"line\n".repeat(80)}`);
  assert.equal(skills([...args, "--check"]).status, 2);
});

test("a user skill says when to use it inside the part of its description a full listing shows", () => {
  const flagged = (lead) => skillSet(join(tree(`---\nname: demo\ndescription: "${lead} Use when asked. Not for that."\n---\n`).dir, "plugin"), { user: ["demo"], internal: [] }).length;
  assert.deepEqual([flagged("Does this."), flagged(`Does ${"x".repeat(LISTED_CHARS)}.`)], [0, 1]);
});

test("--pin-links points a skill's links into Pendulum's repository at the release the plugin's manifest names", () => {
  const link = (ref) => `https://github.com/clockgrove/pendulum/blob/${ref}/docs/A.md`;
  const { dir, args } = tree(`---\nname: demo\n---\n[a](${link("v1.0.0")})\n`);
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "A.md"), "# A\n");
  writeFileSync(join(dir, "plugin", "plugin.json"), '{"version": "2.3.4"}');
  assert.equal(skills(args).status, 4, "a link at another release is refused");
  assert.equal(skills([...args, "--pin-links"]).status, 0);
  assert.ok(readFileSync(join(dir, "plugin", "skills", "demo", "SKILL.md"), "utf8").includes(link("v2.3.4")));
});

test("a skill whose only `pendulum` command is in a fenced block still says how to find it off PATH", () => {
  const flagged = (body) => skillRules(join(tree(`---\nname: demo\n---\n${body}\n`).dir, "plugin")).length;
  assert.deepEqual([flagged("```sh\npendulum status --json\n```"), flagged("```sh\nls\n```")], [1, 0]);
});
