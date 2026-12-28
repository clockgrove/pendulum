#!/usr/bin/env node
// The lint rules the code breaks in places (eslint.config.mjs `ratchets`): a change may break none of them more than the
// commit it started from did. `npm run lint` runs this in the repository's root. Git holds that commit's text, so no count
// is kept anywhere: the files changed since then, uncommitted work included, are linted as they were and as they are.
//
// - A function over the size limit fails when it is new or longer than it was. Each is held to the one that stood in the
//   same place; one with none there, to one of its own name gone from the changed files, so a move or a renamed outer
//   function passes.
// - Any other rule fails when the changed files together break it more often than they did, so code moved between two
//   files costs nothing.
//
// An exception is a comment beside the code, where review sees it: `// eslint-disable-next-line <rule> -- <why>`. One
// that gives no reason does not count. Nor, for a function's size, does one that stood there already: it would lift the
// limit for good, where on any other rule it sits on the one place it excuses. An `eslint <rule>: off` comment is ignored.
//
// A changed file whose old text does not parse is named and left out, so the change that repairs it passes.
//
// The commit is $LINT_BASE (the Quality workflow sets it), else the merge base of HEAD and origin/main.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { ESLint } from "eslint";
import { FUNCTION_LINES, ratchets } from "./eslint.config.mjs";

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

/**
 * What the ratchet rules find in `text` as the file `path`, each {path, line, ...}: `hits` ({rule, message, code: its
 * line's text}), `functions` ({at, name, size, reasons: those of the comments that disable the rule there}) and `excuses`
 * ({reason}, each such comment); or {broken}, why it does not parse.
 */
async function read(eslint, path, text) {
  // The same length, so every place stays where it is.
  const [result] = await eslint.lintText(text.replace(/(\/\*\s*)eslint(?=\s)/g, "$1ESLINT"), { filePath: path, warnIgnored: false });
  const found = { hits: [], functions: [], excuses: [] };
  if (!result) return found;
  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/);
  for (const m of [...result.messages, ...result.suppressedMessages]) {
    if (m.fatal) return { broken: `${path}:${m.line}: ${m.message}` };
    const at = { path, line: m.line };
    const reasons = (m.suppressions ?? []).map((s) => s.justification).filter(Boolean);
    if (m.messageId === "size") found.functions.push({ ...at, ...JSON.parse(m.message), reasons });
    else if (m.messageId === "excuse") found.excuses.push({ ...at, ...JSON.parse(m.message) });
    else if (!reasons.length) found.hits.push({ ...at, rule: m.ruleId, message: m.message, code: lines[m.line - 1].trim() });
  }
  return found;
}

/** Takes from `pool` the first item `same` accepts, or null. */
const take = (pool, same) => {
  const i = pool.findIndex(same);
  return i < 0 ? null : pool.splice(i, 1)[0];
};

/** The functions over the limit in `now` that are new or longer than in `was`, each with what to say. */
function longer(was, now) {
  const old = was.functions.toSorted((a, b) => a.size - b.size);
  const longest = now.functions.toSorted((a, b) => b.size - a.size);
  const inPlace = (f) => (o) => o.path === f.path && o.at === f.at;
  // Of several in one place, the longest first, each with the shortest that covers it.
  const unmatched = longest.filter((f) => !take(old, (o) => inPlace(f)(o) && o.size >= f.size));
  // What still stands in its place and is longer has grown: no function gone from elsewhere accounts for it.
  const grown = unmatched.map((f) => ({ ...f, before: take(old, inPlace(f)) }));
  const worse = grown.filter((f) => f.size > FUNCTION_LINES && (f.before || !take(old, (o) => o.name === f.name && o.size >= f.size)));
  const count = (side, reason) => side.excuses.filter((e) => e.reason === reason).length;
  const fresh = (f) => (reason) => count(now, reason) > count(was, reason) && !was.functions.some((o) => o.name === f.name && o.reasons.includes(reason));
  return worse.filter((f) => !f.reasons.some(fresh(f))).map((f) => {
    const before = f.before ?? old.findLast((o) => o.name === f.name);
    const stale = f.reasons.length ? " The comment that disables the rule here is not new: it counts once, so give this change's own reason." : "";
    return { ...f, rule: SIZE, message: `${f.at} has ${f.size} lines of its own, ${before ? `up from ${before.size}` : "and is new"}: too long to review or test one decision at a time (the limit is ${FUNCTION_LINES}). Move a part that decides or does one thing into a function of its own; comments, blank lines and nested functions do not count.${stale}` };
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
  // Regular files alone, on both sides: a link's target is linted as itself, and a repository inside this one is not ours.
  const held = new Set(paths(git("ls-tree", "-r", "-z", base, ...folders)).filter((l) => l.startsWith("100")).map((l) => l.slice(l.indexOf("\t") + 1)));
  const changed = new Set([...paths(git("diff", "--name-only", "--no-renames", "-z", base, ...folders)), ...paths(git("ls-files", "--others", "--exclude-standard", "-z", ...folders))]);
  const eslint = new ESLint({ cwd: process.cwd(), overrideConfigFile: true, overrideConfig: ratchets });
  const was = { hits: [], functions: [], excuses: [] };
  const now = { hits: [], functions: [], excuses: [] };
  const add = (side, found) => Object.keys(side).forEach((k) => side[k].push(...found[k]));
  for (const path of changed) {
    const old = held.has(path) ? await read(eslint, path, git("show", `${base}:${path}`)) : null;
    const here = lstatSync(path, { throwIfNoEntry: false })?.isFile() ? await read(eslint, path, readFileSync(path, "utf8")) : null;
    if (here?.broken) throw new Error(here.broken);
    if (old?.broken) {
      console.error(`lint ratchet: not compared, as its old text (at ${base.slice(0, 8)}) does not parse: ${old.broken}`);
      continue;
    }
    if (old) add(was, old);
    if (here) add(now, here);
  }
  const ofRule = (side, rule) => side.hits.filter((h) => h.rule === rule);
  const worse = [...longer(was, now), ...[...new Set(now.hits.map((h) => h.rule))].flatMap((rule) => more(ofRule(was, rule), ofRule(now, rule)))];
  for (const h of worse) console.error(`${h.path}:${h.line}  ${h.rule}  ${h.message}`);
  if (!worse.length) return;
  console.error(`\nThis change breaks these rules more than ${base.slice(0, 8)}, the commit it started from. Where one is right to break: // eslint-disable-next-line <rule> -- <why>`);
  process.exitCode = 1;
}

await main().catch((e) => {
  console.error(`lint ratchet: ${e.message}`);
  process.exitCode = 1;
});
