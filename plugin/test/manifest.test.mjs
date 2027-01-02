import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";

const plugin = join(import.meta.dirname, "..");
const read = (p) => JSON.parse(readFileSync(join(plugin, p), "utf8"));

test("the plugin's manifests: the Agent Plugins 1.0 root plugin.json is valid, and every manifest names the same plugin at the same version", () => {
  const root = read("plugin.json");
  assert.equal(root.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
  assert.match(root.name, /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/);
  assert.ok(!/--|\.\./.test(root.name));
  const allowed = new Set(["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"]);
  assert.deepEqual(Object.keys(root).filter((k) => !allowed.has(k)), [], "the spec closes the top-level fields");
  assert.deepEqual(Object.keys(root.author).filter((k) => !["name", "email", "url"].includes(k)), []);
  const versions = Object.fromEntries(["plugin.json", ".claude-plugin/plugin.json", ".codex-plugin/plugin.json"].map((p) => [p, read(p)]).map(([p, m]) => [p, `${m.name}@${m.version}`]));
  assert.equal(new Set(Object.values(versions)).size, 1, JSON.stringify(versions));
});

test("the Claude Code manifest registers every Claude agent definition the plugin ships, so a skill that spawns one finds it", () => {
  const listed = read(".claude-plugin/plugin.json").agents.map((a) => a.replace(/^\.\//, ""));
  const shipped = readdirSync(join(plugin, "agents", "claude")).map((f) => `agents/claude/${f}`);
  assert.deepEqual([...listed].sort(), [...shipped].sort());
});

test("the npm package (package.json) is the CLI at the plugin's release: the same version, and bin is plugin/bin/pendulum", () => {
  const pkg = read("package.json");
  assert.equal(pkg.name, "@clockgrove/pendulum");
  assert.equal(pkg.version, read(".claude-plugin/plugin.json").version, "the release bumps package.json with the three manifests");
  // #1376: each marketplace entry installs the release's tag, never `main`.
  const refs = [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"].map((p) => read(join("..", p)).plugins.find((x) => x.name === "pendulum").source.ref);
  assert.deepEqual(refs, [`v${pkg.version}`, `v${pkg.version}`]);
  assert.deepEqual(pkg.bin, { pendulum: "bin/pendulum" });
});

test("the npm package's files hold every file the CLI and its scripts import, and every part of the plugin but its tests and evals", () => {
  const { files } = read("package.json");
  const covered = (rel) => files.some((f) => rel === f || rel.startsWith(`${f}/`));
  // The plugin as the cloud sandbox ships it (launch.mjs packs the plugin without test/ and evals/): local mode hands this tree to
  // the harness, so a new top-level part is in the package or named here as left out.
  const parts = readdirSync(plugin).filter((p) => !["test", "evals", "node_modules", "package.json", "package-lock.json", ".codexignore", "README.md", "LICENSE"].includes(p));
  assert.deepEqual(parts.filter((p) => !covered(p)), []);
  assert.deepEqual(files.filter((f) => !existsSync(join(plugin, f))), [], "every files entry names a path the plugin has");
  // Every relative import, dynamic import, createRequire load and `new URL(…, import.meta.url)` reachable from
  // bin/pendulum and the scripts.
  const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\w*\(\s*|new URL\(\s*)"(\.{1,2}\/[^"]+)"/g;
  const seen = new Set();
  const missing = [];
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    if (rel.startsWith("..") || !covered(rel)) missing.push(rel);
    if (!/\.mjs$|^bin\/pendulum$/.test(rel)) return;
    for (const [, spec] of readFileSync(join(plugin, rel), "utf8").matchAll(SPEC)) walk(relative(plugin, join(plugin, dirname(rel), spec)));
  };
  for (const f of ["bin/pendulum", ...readdirSync(join(plugin, "scripts")).filter((f) => f.endsWith(".mjs")).map((f) => `scripts/${f}`)]) walk(f);
  assert.ok([...seen].some((p) => p.startsWith("vendor/")), "the walk reaches the vendored libraries");
  assert.deepEqual(missing, []);
});
