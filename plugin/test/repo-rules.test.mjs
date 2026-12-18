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

test("no tracked file is a symbolic link: GitHub cannot stage an Action whose tree holds one that points nowhere", () => {
  // `git ls-files -s`: `<mode> <object> <stage>\t<path>`, a symbolic link's mode 120000.
  const links = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: ROOT, encoding: "utf8", env: { HOME: process.env.HOME, PATH: process.env.PATH } }).split("\0").filter((l) => l.startsWith("120000 ")).map((l) => l.slice(l.indexOf("\t") + 1));
  assert.deepEqual(links, []);
});

test("every secret is referenced by a fixed name: a computed index (secrets[...]) sends every secret to the runner", () => {
  const files = tracked("*.yml", "*.yaml");
  assert.ok(files.includes("action.yml") && files.some((f) => f.startsWith(".github/workflows/")));
  assert.deepEqual(files.filter((f) => /secrets\s*\[/.test(readFileSync(join(ROOT, f), "utf8"))), []);
});

// Per-PR CI stays fast. A job, matrix leg or runner a pull request runs is the maintainer's call: a change here is that
// call, made in review, never a side effect of another change.
const PER_PR = {
  ".github/workflows/quality.yml": { checks: { runsOn: "ubuntu-latest", matrix: null }, "plugin-tests": { runsOn: "ubuntu-latest", matrix: { slice: ["1", "2", "3", "4"] } }, "plugin-tests-floor": { runsOn: "ubuntu-latest", matrix: null }, quality: { runsOn: "ubuntu-latest", matrix: null } },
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

test("every issue form files its issue with a native type", () => {
  const forms = tracked(".github/ISSUE_TEMPLATE/*.yml").filter((f) => !f.endsWith("/config.yml"));
  assert.ok(forms.length);
  assert.deepEqual(forms.filter((f) => !["Feature", "Bug", "Task"].includes(parseYaml(readFileSync(join(ROOT, f), "utf8")).type)), []);
});

test("the committed agent files are what plugin/agents/source.json renders", () => {
  execFileSync(process.execPath, [join(ROOT, "plugin", "agents", "render.mjs"), "--check"], { env: { HOME: process.env.HOME, PATH: process.env.PATH }, stdio: "pipe" });
});

// GitHub's heading anchors: lower case, punctuation but `-` and `_` dropped, each space a hyphen; a repeat gets -1, -2.
const anchorsOf = (md) => {
  const seen = new Map();
  return new Set(md.replace(/^```[\s\S]*?^```/gm, "").split("\n").filter((l) => /^#{1,6} /.test(l)).map((l) => {
    const base = l.replace(/^#+ /, "").trim().toLowerCase().replace(/[`*]/g, "").replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/ /g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  }));
};
test("every relative link in the docs and skills names a file that exists, and a heading it has", () => {
  const broken = [];
  for (const f of tracked("*.md").filter((p) => !p.startsWith("plugin/vendor/") && !p.includes("/fixtures/"))) {
    const md = readFileSync(join(ROOT, f), "utf8").replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`\n]*`/g, "");
    for (const [, target] of md.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue;
      const [path, anchor] = target.split("#");
      const file = path ? join(ROOT, f, "..", decodeURIComponent(path)) : join(ROOT, f);
      let text = null;
      try {
        text = readFileSync(file, "utf8");
      } catch (e) {
        if (e.code === "EISDIR") continue;
        broken.push(`${f}: ${target} (no such file)`);
        continue;
      }
      if (anchor && file.endsWith(".md") && !anchorsOf(text).has(anchor.toLowerCase())) broken.push(`${f}: ${target} (no such heading)`);
    }
  }
  assert.deepEqual(broken, []);
});

// The Vercel adapter overrides @vercel/cli-config's zod for GHSA-mrhx-c7xc-m3w5 only while @vercel/sandbox pins an
// @vercel/oidc below 4.0.9, whose own pin is fixed; once the lockfile has 4.0.9 or later, the override goes.
test("the Vercel adapter's zod override stands only while @vercel/oidc is below 4.0.9", () => {
  const dir = join(ROOT, "plugin", "scripts", "lib", "adapters", "vercel");
  const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  const overridden = !!JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).overrides?.["@vercel/cli-config"]?.zod;
  const [major, minor, patch] = lock.packages["node_modules/@vercel/oidc"].version.split(".").map(Number);
  const fixed = major > 4 || (major === 4 && (minor > 0 || patch >= 9));
  assert.ok(!(overridden && fixed), "@vercel/oidc is 4.0.9 or later: drop the zod override from the adapter's package.json");
});
