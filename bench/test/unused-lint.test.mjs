// The unused-code checks of `npm run lint`: ESLint's no-unused-vars as tools/deps/eslint.config.mjs sets it, and knip
// under tools/deps/knip.jsonc (files) and knip-exports.jsonc, each on code of its own. Needs tools/deps installed (the Quality job installs it first).
import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import config from "../../tools/deps/eslint.config.mjs";

const REPO = resolve(import.meta.dirname, "../..");
const { Linter } = createRequire(join(REPO, "tools/deps/package.json"))("eslint");

test("no-unused-vars reports an unused import, variable, function and last parameter, and passes a field left out of a copy", () => {
  const code = [
    'import { join } from "node:path";',
    "const a = 1;",
    "function b() {}",
    "export const c = (used, unused) => used;",
    "export const d = ({ id, ...rest }) => rest;",
    "export const e = (first, second) => second;",
  ].join("\n");
  for (const file of ["plugin/scripts/x.mjs", "plugin/test/x.mjs", "bench/x.mjs", "tools/x.mjs"]) {
    const lines = new Linter({ cwd: REPO }).verify(code, config, { filename: join(REPO, file) }).filter((m) => m.ruleId === "no-unused-vars").map((m) => m.line);
    assert.deepEqual(lines, [1, 2, 3, 4], file);
  }
});

test("knip reports an export and a file nothing uses, and passes an export only a test uses, a script, a file launched by its URL and a @public export", () => {
  const dir = mkdtempSync(join(tmpdir(), "knip-"));
  const files = {
    "package.json": "{}",
    "plugin/scripts/run.mjs": 'import { used } from "./lib/a.mjs";\nused();\nexport const alone = 1;\n',
    "plugin/scripts/lib/a.mjs": "export const used = () => 1;\nexport const tested = 2;\nexport const dead = 3;\n/** @public Read by its path. */\nexport const reached = 4;\n",
    "plugin/scripts/lib/orphan.mjs": "export const orphan = 1;\n",
    "plugin/scripts/lib/launched.mjs": "export const unread = 1;\n",
    "plugin/test/a.test.mjs": 'import { tested } from "../scripts/lib/a.mjs";\ntested;\nnew URL("../scripts/lib/launched.mjs", import.meta.url);\n',
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  const knip = (settings, include) => {
    const r = spawnSync(process.execPath, [join(REPO, "tools/deps/node_modules/knip/bin/knip.js"), "--config", join(REPO, "tools/deps", settings), "--include", include, "--reporter", "json", "--no-progress"], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 1, r.stderr);
    return JSON.parse(r.stdout).issues;
  };
  assert.deepEqual(knip("knip-exports.jsonc", "exports").flatMap((i) => i.exports.map((e) => e.name)).sort(), ["alone", "dead", "orphan", "unread"]);
  assert.deepEqual(knip("knip.jsonc", "files").map((i) => i.file), ["plugin/scripts/lib/orphan.mjs"]);
});
