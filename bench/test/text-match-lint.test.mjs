// tools/deps/eslint.config.mjs's no-text-match, run through ESLint on code of its own as a file under plugin/scripts:
// the hits it counts against text-match-baseline.json. Needs tools/deps installed (the Quality job installs it first).
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";
import config from "../../tools/deps/eslint.config.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const { Linter } = createRequire(join(REPO, "tools/deps/package.json"))("eslint");
const FILE = join(REPO, "plugin/scripts/lint-fixture.mjs");

/** The lines `rule` reports in `code` (which may leave a name unused), with `baseline` (file: allowed count) standing in for the file's. */
const hits = (code, baseline = {}, rule = "pendulum/no-text-match") =>
  new Linter({ cwd: REPO })
    .verify(code, [...config, { files: ["plugin/scripts/**/*.mjs"], rules: { "no-unused-vars": "off", [rule]: ["error", { baseline }] } }], { filename: FILE })
    .map((m) => (m.ruleId === rule ? m.line : `${m.ruleId}: ${m.message}`));

test("no-text-match counts a substring search, an equality and a switch on outside text; a baseline that holds them passes", () => {
  const code = [
    'export const a = (out) => out.includes("denied");',
    'export const b = (out) => out.indexOf("rate limit") >= 0;',
    'export const c = (out) => out.lastIndexOf("Error") >= 0;',
    'export const d = (res) => res.stdout.trim() === "ok";',
    'export const e = (pr) => pr.body.split("\\n")[0] !== "Merged";',
    'export const f = (r) => { for (const line of r.stderr.split("\\n")) if (line === "fatal") return true; };',
    'export const g = (r) => r.text.split("\\n").some((l) => l == "done");',
    'export const h = (m) => { const said = m.finalText.toLowerCase(); switch (said) { case "yes": return 1; default: return 0; } };',
  ].join("\n");
  assert.deepEqual(hits(code), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(hits(code, { "plugin/scripts/lint-fixture.mjs": 8 }), []);
});

test("no-text-match passes membership in a built array, a separator, and Pendulum's own values", () => {
  const code = [
    'export const a = (k) => ["merged", "closed"].includes(k);',
    'export const b = (s) => s.split(",").includes("all");',
    'export const c = () => process.argv.slice(2).includes("--json");',
    'export const d = (o) => { const names = Object.keys(o); return names.indexOf("model"); };',
    'export const e = (v, r) => v.includes("\\n") || r.stdout.trim() === "";',
    'export const f = function* () { const text = yield { read: "edit" }; return text === "same"; };',
    'export const g = (s) => { switch (s.kind) { case "done": return 1; default: return 0; } };',
  ].join("\n");
  assert.deepEqual(hits(code), []);
});

test("no-read-per-item counts a GitHub read waited for item by item, and passes one made through pooled, a write and a fixed read", () => {
  const code = [
    'import { getIssue as issueOf, graphql, listComments, repoOf, rest } from "./lib/github.mjs"; import { drive } from "./lib/steps.mjs"; import { pooled } from "./lib/logic.mjs";',
    "export const a = async (ns) => { for (const n of ns) await issueOf(n); };",
    "export const b = async (ns, out) => { for (const n of ns) { if (n) out.push((await listComments(n)).length); } };",
    "export const c = async (ns) => { for (const n of ns) await rest(`x/${n}`).catch(() => null); };",
    "export const d = async (ns) => { for (const n of ns) await rest(`x/${n}`, { method: \"DELETE\" }); };",
    "export const e = (sets) => { for (const ns of sets) pooled(ns, 6, async (n) => await issueOf(n)); };",
    "export const f = async (r) => { for (const c of await listComments(r)) r.push(c); };",
    "export const g = async (ns, steps) => { for (const n of ns) await drive(steps, (s) => issueOf(s.n)); };",
    "export class L { async h(ns) { for (const n of ns) await this.readLease(n); } }",
    "export const i = async (xs, wake) => { for (const x of xs) await wake(repoOf(x)); };",
    "export const j = async (xs) => { for (const x of xs) await graphql(\"mutation { a }\", { x }); };",
  ].join("\n");
  assert.deepEqual(hits(code, {}, "pendulum/no-read-per-item"), [2, 3, 4, 8, 9]);
  assert.deepEqual(hits(code, { "plugin/scripts/lint-fixture.mjs": 5 }, "pendulum/no-read-per-item"), []);
});
