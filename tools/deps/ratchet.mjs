#!/usr/bin/env node
// The lint rules the code breaks in places (eslint.config.mjs `ratchets`): a change may break none of them more than the
// commit it started from did. `npm run lint` runs this in the repository's root. Git holds that commit's text, so no count
// is kept anywhere: the files changed since then, uncommitted work included, are linted as they were and as they are.
//
// - A function over the size limit fails when it is new or longer than the function of that name was, in its file or, once
//   gone from there, in another changed file. One that shrank or moved passes.
// - Any other rule fails when the changed files together break it more often than they did, so code moved between two
//   files costs nothing.
//
// An exception is a comment beside the code, where review sees it: `// eslint-disable-next-line <rule> -- <why>`. One
// that gives no reason does not count.
//
// The commit is $LINT_BASE (the Quality workflow sets it), else the merge base of HEAD and origin/main.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ESLint } from "eslint";
import { ratchets } from "./eslint.config.mjs";

const SIZE = "pendulum/max-own-lines";
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const paths = (out) => out.split("\0").filter(Boolean);

/** The commit the change started from. Throws, saying how to fetch it, when this checkout does not hold it. */
function baseCommit() {
  const named = process.env.LINT_BASE;
  try {
    return (named ? git("rev-parse", "--verify", "--quiet", "--end-of-options", `${named}^{commit}`) : git("merge-base", "HEAD", "origin/main")).trim();
  } catch {
    if (named) throw new Error(`the commit to compare with, LINT_BASE=${named}, is not in this checkout. Fetch it: git fetch --depth=1 origin <its full SHA> (for a parent of HEAD: git fetch --deepen=1)`);
    throw new Error("no merge base of HEAD and origin/main in this checkout. Fetch it: git fetch origin main:refs/remotes/origin/main (in a shallow clone, with --unshallow), or name the commit to compare with in LINT_BASE");
  }
}

/** Every place `text`, as the file `path`, breaks a ratchet rule: {path, line, rule, message, code (its line's text)}. */
async function hitsIn(eslint, path, text) {
  const [result] = await eslint.lintText(text, { filePath: path, warnIgnored: false });
  if (!result) return [];
  const unexplained = result.suppressedMessages.filter((m) => m.suppressions.every((s) => !s.justification));
  const lines = text.split("\n");
  return [...result.messages, ...unexplained].map((m) => {
    if (m.fatal) throw new Error(`${path}:${m.line}: ${m.message}`);
    return { path, line: m.line, rule: m.ruleId, message: m.message, code: lines[m.line - 1].trim() };
  });
}

/** Takes from `pool` the first item `same` accepts; whether there was one. */
const take = (pool, same) => {
  const i = pool.findIndex(same);
  if (i >= 0) pool.splice(i, 1);
  return i >= 0;
};

/** The functions over the limit in `now` that `was` does not account for, each with what to say. */
function longer(was, now) {
  const read = (hits) => hits.map((h) => ({ ...h, ...JSON.parse(h.message) })).sort((a, b) => a.size - b.size);
  const old = read(was);
  // Longest first, each with the shortest that covers it; every function in its own file before any looks elsewhere.
  const moved = read(now).reverse().filter((f) => !take(old, (o) => o.path === f.path && o.name === f.name && o.size >= f.size));
  return moved.filter((f) => !take(old, (o) => o.name === f.name && o.size >= f.size)).map((f) => {
    const before = old.findLast((o) => o.name === f.name && o.path === f.path);
    const grew = before ? `up from ${before.size}` : "and was not over the limit before under this name";
    return { ...f, message: `${f.name} has ${f.size} lines of its own, ${grew}: too long to review or test one decision at a time. Move a part that decides or does one thing into a function of its own; comments, blank lines and nested functions do not count.` };
  });
}

/** The new places of one rule, when `now` holds more than `was`: those whose line `was` does not hold. */
function more(was, now) {
  if (now.length <= was.length) return [];
  const old = [...was];
  return now.filter((h) => !take(old, (o) => o.code === h.code)).map((h) => ({ ...h, message: `${h.message} (the changed files held ${was.length} and hold ${now.length})` }));
}

async function main() {
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const base = baseCommit();
  const folders = ["--", "plugin", "bench", "tools"];
  const held = new Set(paths(git("ls-tree", "-r", "-z", "--name-only", base, ...folders)));
  const changed = new Set([...paths(git("diff", "--name-only", "--no-renames", "-z", base, ...folders)), ...paths(git("ls-files", "--others", "--exclude-standard", "-z", ...folders))]);
  const eslint = new ESLint({ cwd: process.cwd(), overrideConfigFile: true, overrideConfig: ratchets });
  const was = [];
  const now = [];
  for (const path of changed) {
    if (held.has(path)) was.push(...(await hitsIn(eslint, path, git("show", `${base}:${path}`))));
    if (existsSync(path)) now.push(...(await hitsIn(eslint, path, readFileSync(join(process.cwd(), path), "utf8"))));
  }
  const worse = [...new Set(now.map((h) => h.rule))].flatMap((rule) => (rule === SIZE ? longer : more)(was.filter((h) => h.rule === rule), now.filter((h) => h.rule === rule)));
  for (const h of worse) console.error(`${h.path}:${h.line}  ${h.rule}  ${h.message}`);
  if (!worse.length) return;
  console.error(`\nThis change breaks these rules more than ${base.slice(0, 8)}, the commit it started from. Where one is right to break: // eslint-disable-next-line <rule> -- <why>`);
  process.exitCode = 1;
}

await main().catch((e) => {
  console.error(`lint ratchet: ${e.message}`);
  process.exitCode = 1;
});
