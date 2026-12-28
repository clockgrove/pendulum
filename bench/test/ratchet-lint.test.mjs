// tools/deps/ratchet.mjs, run on small git repositories of its own: what a change may break of the lint rules the code
// breaks in places. Needs tools/deps installed (the Quality job installs it first).
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const RATCHET = resolve(import.meta.dirname, "../../tools/deps/ratchet.mjs");
const A = "plugin/scripts/a.mjs";
const B = "plugin/scripts/lib/b.mjs";

/** A repository whose origin/main holds `files`, on a branch of its own: {dir, git, write, commit, lint}. */
function repository(files) {
  const dir = mkdtempSync(join(tmpdir(), "ratchet-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (changes) => {
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  };
  const commit = (changes) => {
    write(changes);
    git("add", ".");
    git("commit", "-q", "-m", "change");
  };
  git("init", "-q", "-b", "work");
  commit(files);
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { dir, git, write, commit, lint: (base = "") => lintIn(dir, base) };
}

/** The ratchet's run in `dir`, `base` its LINT_BASE: {status, broken: ["file:line rule"]}. */
function lintIn(dir, base = "") {
  const r = spawnSync(process.execPath, [RATCHET], { cwd: dir, encoding: "utf8", env: { ...process.env, LINT_BASE: base } });
  return { status: r.status, broken: r.stderr.split("\n").map((l) => l.split("  ")).filter((p) => p.length === 3).map(([at, rule]) => `${at} ${rule}`) };
}
const PASSED = { status: 0, broken: [] };
const failed = (...broken) => ({ status: 1, broken });
const long = (at) => `${at} pendulum/max-own-lines`;

/** A function `name` of `n` lines of its own. */
const lines = (name, n) => `${[`export function ${name}() {`, ...Array.from({ length: n - 2 }, (_, i) => `  name(${i});`), "}"].join("\n")}\n`;
const match = (name) => `export const ${name} = (out) => out.includes("${name}");\n`;

test("ratchet: a function over the limit may shrink, not grow or come new, committed or not", () => {
  const r = repository({ [A]: lines("f", 70) });
  assert.deepEqual(r.lint(), PASSED, "nothing changed");
  r.write({ [A]: lines("f", 71) });
  assert.deepEqual(r.lint(), failed(long(`${A}:1`)), "not committed yet");
  r.commit({});
  assert.deepEqual(r.lint(), failed(long(`${A}:1`)));
  r.commit({ [A]: lines("f", 65) });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [B]: lines("g", 61) });
  assert.deepEqual(r.lint(), failed(long(`${B}:1`)), "a new file git does not know");
  r.write({ [B]: lines("g", 60) });
  assert.deepEqual(r.lint(), PASSED, "at the limit");
});

test("ratchet: a function's own lines leave out blank and comment-only ones and those of a function nested in it", () => {
  const r = repository({ [A]: "" });
  const nested = ["", "  // why", "  /* and", "     how */", "  f(() => {", ...Array.from({ length: 50 }, () => "    f();"), "  });"].join("\n");
  // Of nested, the lines the inner function starts and ends on are the outer one's too.
  const f = (n) => lines("f", n).replace("\n}\n", `\n${nested}\n}\n`);
  r.write({ [A]: f(58) });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: f(59) });
  assert.deepEqual(r.lint(), failed(long(`${A}:1`)));
});

test("ratchet: a function or a match moved to another file passes; a second copy of either fails", () => {
  const r = repository({ [A]: lines("f", 70) + match("merged"), [B]: "" });
  r.write({ [A]: "", [B]: lines("f", 70) + match("merged") });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: lines("f", 70) + match("merged") });
  assert.deepEqual(r.lint().status, 1);
  assert.deepEqual(r.lint().broken.filter((b) => b.includes("max-own-lines")).length, 1, "one of the two is new");
});

test("ratchet: a rule broken more often than before fails at the new place, and as often passes", () => {
  const r = repository({ [A]: match("merged") });
  r.write({ [A]: match("closed") });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: match("closed") + match("merged") });
  assert.deepEqual(r.lint(), failed(`${A}:1 pendulum/no-text-match`));
});

test("ratchet: two branches that each shrink the same function merge, and the merge passes", () => {
  const r = repository({ [A]: lines("f", 80) });
  const without = (...cut) => lines("f", 80).split("\n").filter((_, i) => !cut.includes(i)).join("\n");
  r.git("checkout", "-q", "-b", "one");
  r.commit({ [A]: without(5) });
  r.git("checkout", "-q", "-b", "two", "origin/main");
  r.commit({ [A]: without(70) });
  assert.deepEqual(r.lint(), PASSED);
  r.git("merge", "-q", "--no-edit", "one");
  assert.deepEqual(r.lint(), PASSED);
  assert.deepEqual(r.lint("HEAD^1"), PASSED);
});

test("ratchet: an exception beside the code passes with a reason, and fails without one", () => {
  const r = repository({ [A]: "" });
  const off = (rule, why) => `// eslint-disable-next-line pendulum/${rule}${why}\n`;
  r.write({ [A]: off("max-own-lines", " -- one table") + lines("f", 70) + off("no-text-match", " -- git's own format") + match("merged") });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: off("max-own-lines", "") + lines("f", 70) + off("no-text-match", "") + match("merged") });
  assert.deepEqual(r.lint(), failed(long(`${A}:2`), `${A}:73 pendulum/no-text-match`));
});

test("ratchet: a base this checkout does not hold fails; a shallow, detached one that names its base works", () => {
  const r = repository({ [A]: lines("f", 70) });
  r.commit({ [A]: lines("f", 71) });
  r.git("clone", "-q", "--no-local", "--depth=2", pathToFileURL(r.dir).href, "clone");
  const clone = join(r.dir, "clone");
  r.git("-C", clone, "checkout", "-q", "--detach");
  assert.deepEqual(lintIn(clone, "HEAD^1"), failed(long(`${A}:1`)));
  assert.deepEqual(lintIn(clone, "HEAD^1^1"), failed());
  r.git("-C", clone, "remote", "remove", "origin");
  assert.deepEqual(lintIn(clone), failed(), "no origin/main");
});

/** `inner`, a function of `n` lines, inside a small function `outer`. */
const inside = (outer, n) => `export function ${outer}() {\n${lines("inner", n).replace("export ", "")}  inner();\n}\n`;

test("ratchet: a nested function moved out, or whose outer one is renamed, passes; one that grew on the way fails", () => {
  const r = repository({ [A]: inside("outer", 70), [B]: "" });
  r.write({ [A]: inside("renamed", 70) });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: inside("renamed", 71) });
  assert.deepEqual(r.lint(), failed(long(`${A}:2`)));
  r.write({ [A]: "", [B]: lines("inner", 70) });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [B]: lines("inner", 71) });
  assert.deepEqual(r.lint(), failed(long(`${B}:1`)));
});

test("ratchet: a function that grew in its place fails, though a longer one of its name shrank or went", () => {
  const r = repository({ [A]: inside("a", 90) + inside("b", 70) });
  r.write({ [A]: inside("a", 61) + inside("b", 80) });
  assert.deepEqual(r.lint(), failed(long(`${A}:66`)));
  r.write({ [A]: inside("b", 80) });
  assert.deepEqual(r.lint(), failed(long(`${A}:2`)));
});

test("ratchet: a file whose old text does not parse may be repaired or deleted; a new text that does not fails", () => {
  const r = repository({ [A]: `${lines("f", 70)}}`, [B]: "}" });
  r.write({ [A]: lines("f", 70) });
  r.git("rm", "-q", B);
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [B]: "}}" });
  assert.deepEqual(r.lint(), failed());
});

test("ratchet: a link, a nested repository and a U+2028 in a file are no obstacle", () => {
  const r = repository({ [A]: "" });
  symlinkSync("lib", join(r.dir, "plugin/scripts/link"));
  r.git("init", "-q", "plugin/nested");
  r.git("-C", "plugin/nested", "commit", "-q", "--allow-empty", "-m", "nested");
  assert.deepEqual(r.lint(), PASSED);
  r.commit({});
  r.write({ [A]: `export const s = "\u2028";\n${match("merged")}` });
  assert.deepEqual(r.lint(), failed(`${A}:3 pendulum/no-text-match`), "ESLint counts U+2028 as a line's end");
  r.commit({ [A]: "export {};" });
  assert.deepEqual(r.lint("HEAD^1"), PASSED, "the link and the repository are in both");
});

test("ratchet: a comment that configures a rule off changes nothing", () => {
  const r = repository({ [A]: "" });
  r.write({ [A]: `/* eslint pendulum/max-own-lines: "off", pendulum/no-text-match: "off" -- why */\n${lines("f", 70)}${match("merged")}` });
  assert.deepEqual(r.lint(), failed(long(`${A}:2`), `${A}:72 pendulum/no-text-match`));
});

test("ratchet: a size exception counts in the change that writes it or rewrites its reason, not after", () => {
  const off = (why) => `// eslint-disable-next-line pendulum/max-own-lines -- ${why}\n`;
  const r = repository({ [A]: off("one table") + lines("f", 70), [B]: `/* eslint-disable pendulum/max-own-lines -- tables */\n${lines("g", 9)}` });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [A]: off("one table") + lines("f", 80) });
  assert.deepEqual(r.lint(), failed(long(`${A}:2`)));
  r.write({ [A]: off("a longer table") + lines("f", 80) });
  assert.deepEqual(r.lint(), PASSED);
  r.write({ [B]: `/* eslint-disable pendulum/max-own-lines -- tables */\n${lines("g", 9)}${lines("h", 70)}` });
  assert.deepEqual(r.lint(), failed(long(`${B}:11`)), "a new function under a comment that is not");
});
