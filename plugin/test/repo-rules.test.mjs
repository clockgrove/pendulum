import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseYaml } from "../scripts/lib/yaml.mjs";

// Rules of this repository that a check holds, so no prose has to.
const ROOT = join(import.meta.dirname, "..", "..");
const tracked = (...globs) => execFileSync("git", ["ls-files", "--", ...globs], { cwd: ROOT, encoding: "utf8", env: { HOME: process.env.HOME, PATH: process.env.PATH } }).split("\n").filter(Boolean);

test("every secret is referenced by a fixed name: a computed index (secrets[...]) sends every secret to the runner", () => {
  const files = tracked("*.yml", "*.yaml");
  assert.ok(files.includes("action.yml") && files.some((f) => f.startsWith(".github/workflows/")));
  assert.deepEqual(files.filter((f) => /secrets\s*\[/.test(readFileSync(join(ROOT, f), "utf8"))), []);
});

// Per-PR CI stays fast. A job, matrix leg or runner a pull request runs is the maintainer's call: a change here is that
// call, made in review, never a side effect of another change.
const PER_PR = {
  ".github/workflows/quality.yml": { checks: { runsOn: "ubuntu-latest", matrix: null }, "plugin-tests": { runsOn: "ubuntu-latest", matrix: { slice: ["1", "2", "3", "4"] } }, quality: { runsOn: "ubuntu-latest", matrix: null } },
};
test("the jobs a pull request runs are the pinned set", () => {
  const shape = {};
  for (const f of tracked(".github/workflows/*.yml")) {
    const wf = parseYaml(readFileSync(join(ROOT, f), "utf8"));
    const on = wf.on ?? wf[true];
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
    if (!events.some((e) => e === "pull_request" || e === "pull_request_target" || e === "merge_group")) continue;
    shape[f] = Object.fromEntries(Object.entries(wf.jobs).map(([k, j]) => [k, { runsOn: j["runs-on"], matrix: j.strategy?.matrix ?? null }]));
  }
  assert.deepEqual(shape, PER_PR);
});
