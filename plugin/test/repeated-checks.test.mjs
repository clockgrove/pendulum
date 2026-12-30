import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkCommands, checkFiles } from "../scripts/lib/check-commands.mjs";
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
  assert.deepEqual(rows.map((r) => [r.status, r.commands, r.test, r.named]), [["WARN", ["npm run all", "pnpm run unit"], scripts.unit, "pnpm run unit"]]);
});

test("a second call inside the same script must be edited there", async () => {
  const scripts = { check: "npm test && npm test", test: "node --test" };
  const rows = await scan({ "package.json": { scripts } }, ["npm run check"]);
  assert.deepEqual(rows.map((r) => [r.named, r.edit]), [[null, "npm run check"]]);
});

test("a command with a type check cannot become a named test runner", async () => {
  const mixed = "tsc && node --test a.js";
  const rows = await scan({}, [mixed, "node --test *.js"]);
  assert.deepEqual(rows.map((r) => [r.named, r.edit]), [[null, mixed]]);
});

test("Yarn follows the test script", async () => {
  const files = checkFiles(fixture({ "package.json": { scripts: { test: "pytest" } } }));
  assert.deepEqual((await checkCommands(files, "yarn test")).map((c) => c.words), [["pytest"]]);
});

test("Bun runs a package script through run", async () => {
  const files = checkFiles(fixture({ "package.json": { scripts: { test: "pytest" } } }));
  assert.deepEqual((await checkCommands(files, "bun run test")).map((c) => c.words), [["pytest"]]);
});

test("script expansion discards the entire command past 1,000 calls", async () => {
  const scripts = { s10: "pytest" };
  for (let i = 0; i < 10; i++) scripts[`s${i}`] = `npm run s${i + 1} && npm run s${i + 1}`;
  const files = checkFiles(fixture({ "package.json": { scripts } }));
  assert.equal((await checkCommands(files, "tsc && npm run s0")).length, 0);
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

const ci = ".github/workflows/ci.yml";
const suite = { run: "node --test" };
const workflow = (on, job = {}, env) => ({ on, env, jobs: { tests: { steps: [suite], ...job } } });
const both = ["pull_request", "schedule"];

function scheduled(job, env) {
  return scan({ [ci]: workflow("pull_request"), ".github/workflows/later.yml": workflow("schedule", job, env) });
}

test("a workflow environment can select another suite", async () => {
  assert.deepEqual(await scheduled({}, { FULL_SUITE: 1 }), []);
});

test("a job environment can select another suite", async () => {
  assert.deepEqual(await scheduled({ env: { FULL_SUITE: 1 } }), []);
});

test("a step environment can select another suite", async () => {
  assert.deepEqual(await scheduled({ steps: [{ ...suite, env: { FULL_SUITE: 1 } }] }), []);
});

test("a different runner is independent coverage", async () => {
  assert.deepEqual(await scheduled({ "runs-on": "windows-latest" }), []);
});

test("a different container is independent coverage", async () => {
  assert.deepEqual(await scheduled({ container: "node:24" }), []);
});

test("a different service is independent coverage", async () => {
  assert.deepEqual(await scheduled({ services: { db: { image: "postgres" } } }), []);
});

test("setup action inputs determine the runtime before a test", async () => {
  const job = (version) => ({ steps: [{ uses: "actions/setup-node@v4", with: { "node-version": version } }, suite] });
  assert.deepEqual(await scan({ [ci]: workflow("pull_request", job(22)), ".github/workflows/later.yml": workflow("schedule", job(24)) }), []);
});

test("an event-dependent environment splits a single test step", async () => {
  const env = { FULL_SUITE: "${{ github.event_name == 'schedule' }}" };
  assert.deepEqual(await scan({ [ci]: workflow(both, { steps: [{ ...suite, env }] }) }), []);
});

test("an earlier action can read the event to select test inputs", async () => {
  const setup = { uses: "actions/checkout@v4", with: { ref: "${{ github.event.pull_request.head.sha }}" } };
  assert.deepEqual(await scan({ [ci]: workflow(both, { steps: [setup, suite] }) }), []);
});

test("a selection of literal test files is not a scheduled suite", async () => {
  assert.deepEqual(await scan({ [ci]: workflow(both, { steps: [{ run: "node --test a.js b.js" }] }) }), []);
});

test("without a queue the suite stays on pull requests", async () => {
  const rows = await scan({ [ci]: workflow(both) });
  assert.deepEqual(rows.map((r) => r.fullSuiteOn), ["pull_request"]);
});

test("one test step on three events has one location", async () => {
  const file = ".github/workflows/ci.yml";
  const rows = await scan({
    [file]: "on:\n  pull_request:\n  merge_group:\n  schedule: [{cron: '0 0 * * *'}]\njobs:\n  a:\n    steps:\n      - run: node --test",
  });
  assert.deepEqual(rows.map((r) => [r.events, r.locations, r.fullSuiteOn]), [[["pull_request", "merge_group", "schedule"], [{ file, line: 8 }], "merge_group"]]);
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

function turboTasks(words) {
  const pkg = { scripts: { typecheck: "tsc" } };
  const files = checkFiles(fixture({
    "package.json": { workspaces: ["a", "b"] }, "turbo.json": { tasks: { lint: {}, typecheck: {} } },
    "a/package.json": pkg, "b/package.json": pkg,
    "a/tsconfig.json": shared, "b/tsconfig.json": shared, "shared.ts": "",
  }));
  return configuredChecks(files, [{ cwd: ".", words }], null);
}

test("Turbo accepts a task without run", async () => {
  assert.deepEqual((await turboTasks(["turbo", "typecheck"])).map((r) => r.source), ["shared.ts"]);
});

test("Turbo can select a compiler after another task", async () => {
  assert.deepEqual((await turboTasks(["turbo", "run", "lint", "typecheck"])).map((r) => r.source), ["shared.ts"]);
});

function dependency(entry) {
  const pkg = { dependencies: { lib: "*" } };
  return compare({}, {
    "package.json": { workspaces: ["a", "b", "lib"] }, "a/package.json": pkg, "b/package.json": pkg,
    "a/tsconfig.json": {}, "a/index.ts": "", "b/index.ts": "",
    "lib/package.json": { name: "lib", ...entry }, "lib/src/index.ts": "",
  });
}

test("a workspace dependency exposes TypeScript source through main", async () => {
  const rows = await dependency({ main: "src/index.ts" });
  assert.deepEqual(rows.map((r) => [r.source, r.locations[0].file]), [["lib/src/index.ts", "lib/package.json"]]);
});

test("a workspace dependency exposes TypeScript source through its root export", async () => {
  const rows = await dependency({ exports: { ".": { default: "./src/index.ts" } } });
  assert.deepEqual(rows.map((r) => [r.source, r.packages]), [["lib/src/index.ts", ["a", "b"]]]);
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

test("the default Turbo cache belongs to the local clone", async () => {
  const rows = await scan({ "turbo.json": {} }, [], {}, true);
  assert.deepEqual(rows.map((r) => [r.setting, r.dir]), [["PENDULUM_LOCAL_CACHE_PATHS", ".turbo/cache"]]);
});

test("the default Nx cache belongs to the local clone", async () => {
  const rows = await scan({ "nx.json": {} }, [], {}, true);
  assert.deepEqual(rows.map((r) => r.dir), [".nx/cache"]);
});

test("a Turbo cache flag overrides the configured path", async () => {
  const rows = await scan({ "turbo.json": { tasks: { check: {} }, cacheDir: "elsewhere" } }, ["turbo run check --cache-dir=.turbo/cache"], {}, true);
  assert.deepEqual(rows.map((r) => r.dir), [".turbo/cache"]);
});

test("a Turbo script can supply the cache directory as a separate word", async () => {
  const scripts = { check: "turbo run check --cache-dir .custom --concurrency=2" };
  const rows = await scan({ "package.json": { scripts } }, ["npm run check"], {}, true);
  assert.deepEqual(rows.map((r) => [r.dir, r.locations]), [[".custom", [{ file: "package.json", line: 1 }]]]);
});

test("an unrecognized Turbo invocation cannot establish the configured cache path", async () => {
  const config = { tasks: { check: {} }, cacheDir: ".results" };
  const rows = await scan({ "turbo.json": config }, ["turbo run check --filter=a --cache-dir=/outside"], {}, true);
  assert.deepEqual(rows, []);
});

test("the shell cache list replaces the workflow list", async (t) => {
  process.env.PENDULUM_LOCAL_CACHE_PATHS = "one\n./result/";
  t.after(() => { delete process.env.PENDULUM_LOCAL_CACHE_PATHS; });
  const config = { cacheDir: "result/tasks", tasks: { check: {} } };
  assert.deepEqual(await scan({ "turbo.json": config }, [], { PENDULUM_LOCAL_CACHE_PATHS: "other" }, true), []);
});

test("setup evaluates the proposed cache list", async () => {
  const checkout = fixture({ "turbo.json": { tasks: { check: {} }, cacheDir: ".results" } });
  const args = { local_cache_paths: ".results" };
  assert.deepEqual(await setupWarnings({ steps: ["workflow"], checkout, inputs: { route: "local" }, args }), []);
});

test("listing the build info file itself covers that cache", async () => {
  const compilerOptions = { incremental: true, tsBuildInfoFile: "out/build.info" };
  const files = checkFiles(fixture({ "tsconfig.json": { compilerOptions } }));
  assert.deepEqual(await configuredChecks(files, [], [compilerOptions.tsBuildInfoFile]), []);
});

test("guards exclude uncertain checks and stop at the checkout and script cycle", async () => {
  const checkout = fixture({ "package.json": { scripts: { check: "pytest && npm run check" } } });
  symlinkSync(fixture({ "outside.json": "{}" }), join(checkout, "link"), "dir");
  const files = checkFiles(checkout);
  const guards = [
    ["matrix", scan({ [ci]: workflow(both, { strategy: { matrix: { node: [22, 24] } } }) }), []],
    ["job if", scan({ [ci]: workflow(both, { if: "github.event_name == 'schedule'" }) }), []],
    ["symlink", files.read("link/outside.json"), null],
    ["cycle", checkCommands(files, "npm run check").then((calls) => calls.map((c) => c.words)), [["pytest"]]],
    ["cacheKnown", repeatedChecks({ checkout: fixture({ "nx.json": { cacheDirectory: "cache", targetDefaults: { build: { cache: true } } } }), inputs: {}, local: true, cacheKnown: false }), []],
    ["ciChecks", repeatedChecks({ checkout, inputs: { validation: ["pytest", "pytest"], ciChecks: ["test"] }, local: false }), []],
  ];
  for (const [name, value, expected] of guards) assert.deepEqual(await value, expected, name);
});
