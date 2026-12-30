import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkFiles } from "../scripts/lib/check-commands.mjs";
import { repeatedChecks } from "../scripts/lib/repeated-checks.mjs";
import { configuredChecks } from "../scripts/lib/shared-source.mjs";
import { setupWarnings } from "../scripts/setup.mjs";

function fixture(files) {
  const checkout = mkdtempSync(join(tmpdir(), "repeats-"));
  for (const [name, value] of Object.entries(files)) {
    const file = join(checkout, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  }
  return checkout;
}

function scan(files, validation = [], wf = {}, local = false) {
  return repeatedChecks({ checkout: fixture(files), inputs: { validation }, local, wf });
}

test("two script paths in a pass reach one test in the same directory", async () => {
  const scripts = { all: "pnpm run unit && npm run lint", unit: "node --test", lint: "echo 'node --test'" };
  const rows = await scan({ "package.json": { scripts } }, ["npm run all", "serial: pnpm run unit", "named: node --test"]);
  assert.deepEqual(rows.map((r) => [r.status, r.commands, r.test, Boolean(r.fix)]), [["WARN", ["npm run all", "pnpm run unit"], scripts.unit, true]]);
});

test("a literal test file is already selected by another validation command", async () => {
  const file = "node --test test/a.mjs";
  const rows = await scan({}, [file, "node --test test/*.mjs", "cd sub && node --test test/b.mjs"]);
  assert.deepEqual(rows.map((r) => r.test), [file]);
});

test("local validation replaces the normal list and excludes named runners", async () => {
  const cmd = "pytest";
  const rows = await scan({}, ["node --test", "node --test"], { PENDULUM_LOCAL_VALIDATION: `${cmd}, ${cmd}, named: node --test, node --test` }, true);
  assert.deepEqual(rows.map((r) => r.test), [cmd]);
});

test("step-by-step setup shows the proposed validation once", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "setup-"));
  const options = { checkout, inputs: { validation: ["pytest", "pytest"] }, args: {} };
  const results = await Promise.all(["workflow", "labels"].map((step) => setupWarnings({ ...options, steps: [step] })));
  assert.deepEqual(results.map((rows) => rows.map((row) => row.test)), [["pytest"], []]);
});

test("a scheduled suite and an unconditional merge check cite the actual run lines", async () => {
  const pr = ".github/workflows/check.yml", schedule = ".github/workflows/long.yaml";
  const rows = await scan({
    [pr]: "on: [merge_group]\njobs:\n  a:\n    steps:\n      - if: false\n        run: npm test\n      - run: |\n          echo tests\n          npm test",
    [schedule]: "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  a:\n    steps:\n      - run: node --test",
    "package.json": { scripts: { test: "node --test" } },
  });
  assert.deepEqual(rows.map((r) => r.locations), [[{ file: pr, line: 9 }, { file: schedule, line: 7 }]]);
});

const check = { scripts: { check: "tsc --noEmit" } };

test("one test step on three events has one location", async () => {
  const file = ".github/workflows/ci.yml";
  const rows = await scan({
    [file]: "on:\n  pull_request:\n  merge_group:\n  schedule: [{cron: '0 0 * * *'}]\njobs:\n  a:\n    steps:\n      - run: node --test",
  });
  assert.deepEqual(rows.map((r) => [r.events, r.locations]), [[["pull_request", "merge_group", "schedule"], [{ file, line: 8 }]]]);
});

const shared = { files: ["../shared.ts"] };
function compare(config, extra = {}) {
  const files = checkFiles(fixture({
    "package.json": { workspaces: ["a", "b"] },
    "a/package.json": {}, "b/package.json": {},
    "a/tsconfig.json": shared, "b/tsconfig.json": config,
    "shared.ts": "", ...extra,
  }));
  const calls = ["a", "b"].map((cwd) => ({ cwd, script: `${cwd}/package.json`, words: ["tsc"] }));
  return configuredChecks(files, calls, null);
}

test("the last base supplying files determines their directory and line", async () => {
  const rows = await compare({ extends: ["./base", "../settings/base"] }, {
    "b/base.json": { files: ["other.ts"] }, "b/other.ts": "",
    "settings/base.json": '{ /* options\n */ "$schema": "https://example.org",\n "files": ["../shared.ts",], }',
  });
  assert.deepEqual(rows.map((r) => r.locations[1]), [{ file: "settings/base.json", line: 3 }]);
});

test("a package extends cannot be resolved as a sibling config", async () => {
  assert.deepEqual(await compare({ extends: "base", ...shared }, { "b/base.json": {} }), []);
});

test("a missing explicit file invalidates the project's other evidence", async () => {
  assert.deepEqual(await compare({ files: ["../shared.ts", "missing.ts"] }), []);
});

test("an unresolved paths wildcard leaves the project out", async () => {
  assert.deepEqual(await compare({ ...shared, compilerOptions: { paths: { "lib/*": ["../*/src/*.ts"] } } }), []);
});

test("a declared workspace dependency supplies the wildcard in an inherited source path", async () => {
  const pkg = { dependencies: { "@scope/lib": "*" } };
  const config = { extends: "../base" };
  const rows = await compare(config, {
    "package.json": { workspaces: ["a", "b", "lib"] },
    "a/package.json": pkg, "b/package.json": pkg,
    "a/tsconfig.json": config, "a/index.ts": "", "b/index.ts": "",
    "lib/package.json": { name: "@scope/lib" }, "lib/index.ts": "",
    "base.json": { compilerOptions: { paths: { "@scope/*": ["./*/index.ts"] } } },
  });
  assert.deepEqual(rows.map((r) => r.source), ["lib/index.ts"]);
});

test("a referenced project unable to emit declarations leaves the consumer out", async () => {
  const compilerOptions = { composite: true, noEmit: true };
  const rows = await compare({ ...shared, references: [{ path: "../lib" }] }, { "lib/tsconfig.json": { compilerOptions } });
  assert.deepEqual(rows, []);
});

test("an unfiltered workspace task groups files from the same shared setting", async () => {
  const files = checkFiles(fixture({
    "package.json": { workspaces: ["a", "b"] }, "turbo.json": { tasks: { check: {} } },
    "a/package.json": check, "b/package.json": check,
    "a/tsconfig.json": { extends: "../base" }, "b/tsconfig.json": { extends: "../base" },
    "base.json": { include: ["shared/**/*.ts"] }, "shared/x.ts": "", "shared/sub/y.ts": "",
  }));
  const rows = await configuredChecks(files, [{ cwd: ".", words: ["turbo", "run", "check", "--cache-dir=.build"] }], null);
  assert.deepEqual(rows.map((r) => r.packages), [["a", "b"]]);
});

test("a composite project's build info is relative to the base that sets it", async () => {
  const files = checkFiles(fixture({
    "tsconfig.json": { extends: "./options/base", compilerOptions: { composite: true } },
    "options/base.json": { compilerOptions: { tsBuildInfoFile: "./cache/info" } },
  }));
  assert.deepEqual((await configuredChecks(files, [], [])).map((r) => r.dir), ["options/cache"]);
});

test("two selected packages inherit an external include relative to its declaring config", async () => {
  const rows = await scan({
    "pnpm-workspace.yaml": "packages: ['p/*']",
    "p/a/package.json": check, "p/b/package.json": check,
    "p/a/tsconfig.json": { extends: "../../base" },
    "p/b/tsconfig.json": { extends: "../../base" },
    "base.json": '{\n // shared\n "include": ["src/*.ts"],\n}',
    "src/a.ts": "",
  }, ["pnpm -r run check"]);
  assert.deepEqual(rows.map((r) => [r.source, r.locations[0]]), [["src/a.ts", { file: "base.json", line: 3 }]]);
});

test("two package scripts resolve their workspace dependency to source, a reference uses declarations", async () => {
  const pkg = { ...check, dependencies: { lib: "*" } };
  const compilerOptions = { paths: { lib: ["../lib/index.ts"] } };
  const rows = await scan({
    "package.json": { workspaces: ["p/*"] },
    "p/lib/package.json": { name: "lib" }, "p/lib/index.ts": "",
    "p/lib/tsconfig.json": { compilerOptions: { composite: true } },
    "p/a/package.json": pkg, "p/b/package.json": pkg, "p/c/package.json": pkg,
    "p/a/tsconfig.json": { compilerOptions }, "p/b/tsconfig.json": { compilerOptions },
    "p/c/tsconfig.json": { compilerOptions, references: [{ path: "../lib" }] },
    "p/a/index.ts": "", "p/b/index.ts": "", "p/c/index.ts": "",
  }, ["npm run check --workspaces --if-present"]);
  assert.deepEqual(rows.map((r) => [r.source, r.locations.map((l) => l.file)]), [["p/lib/index.ts", ["p/a/tsconfig.json", "p/b/tsconfig.json"]]]);
});

test("a local cache warning names the configured folder outside the workflow's listed paths", async () => {
  const rows = await scan({
    "turbo.json": '{\n "cacheDir": ".build/results", "tasks": {"build":{"cache":true}}}',
    "nx.json": { cacheDirectory: "other/cache", targetDefaults: { build: { cache: true } } },
    "tsconfig.json": { compilerOptions: { incremental: false, tsBuildInfoFile: "skip/file" } },
  }, [], { PENDULUM_LOCAL_CACHE_PATHS: ".builder, ./other/" }, true);
  assert.deepEqual(rows.map((r) => [r.status, r.dir, r.locations]), [["WARN", ".build/results", [{ file: "turbo.json", line: 2 }]]]);
});
