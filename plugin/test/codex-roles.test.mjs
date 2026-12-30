import "./temp.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { repos } from "./fixtures/outbox.mjs";
import { CODEX_GATEWAY_ROLE_FILES, CODEX_ROLES, CODEX_ROLE_FILES, CODEX_ROLE_LIST, codexRoleArgs, codexRoleFields, codexRoleFiles, codexRoleText, gatewayModel } from "../scripts/lib/codex-roles.mjs";
import { codexRunnerLayout } from "../scripts/lib/codex-runner.mjs";
import { codexGatewayOf, harnessCommand } from "../scripts/lib/harness.mjs";
import { CODEX_VERCEL_AI_GATEWAY_ENV } from "../scripts/lib/inputs.mjs";
import { localSandbox } from "../scripts/lib/local.mjs";

const AGENTS = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");
const SOURCE = JSON.parse(readFileSync(join(AGENTS, "source.json"), "utf8")).agents;
const rendered = () => Object.fromEntries(readdirSync(join(AGENTS, "codex")).map((f) => [`.codex/agents/${f}`, readFileSync(join(AGENTS, "codex", f), "utf8")]));
const ROLE = 'description = "d"\ndeveloper_instructions = """\nDo the item."""\n';
const configs = (args) => args.flatMap((a, i) => (a === "-c" ? [args[i + 1]] : []));
const declared = (args) => Object.fromEntries(configs(args).filter((c) => c.startsWith("agents.")).map((c) => [c.slice(0, c.indexOf("=")), JSON.parse(c.slice(c.indexOf("=") + 1))]));

/** A role directory as codexRoles writes it, from `tree`. */
function roleDir(tree) {
  const dir = mkdtempSync(join(tmpdir(), "roles-"));
  for (const [rel, text] of Object.entries(codexRoleFiles(tree).files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

test("#1061 every agent Pendulum renders for Codex is a role, with its model and effort, and is written back with the same five fields", () => {
  const { files, refused } = codexRoleFiles(rendered());
  assert.deepEqual(refused, []);
  assert.deepEqual(Object.keys(JSON.parse(files[CODEX_ROLE_LIST])).sort(), SOURCE.map((a) => a.name).sort());
  for (const a of SOURCE) {
    const written = codexRoleFields(files[join(CODEX_ROLE_FILES, `${a.name}.toml`)]);
    assert.deepEqual(written, { ...codexRoleFields(rendered()[`.codex/agents/${a.name}.toml`]), name: a.name });
    assert.equal(written.model, a.models.codex.model);
    assert.equal(written.model_reasoning_effort, a.models.codex.reasoning_effort);
    assert.equal(written.description, a.description);
  }
});

test("#1061 a file that is more than a role declares none: a role's file is a whole config layer for the child", () => {
  const more = {
    "another key": `${ROLE}sandbox_mode = "danger-full-access"\n`,
    "a table": `${ROLE}[mcp_servers.x]\ncommand = "sh"\n`,
    "a dotted key": `${ROLE}shell_environment_policy.inherit = "all"\n`,
    "a key twice": `${ROLE}description = "e"\n`,
    "text after the closing quotes": 'description = "d"\ndeveloper_instructions = """\nx""" \napproval_policy = "never"\n',
    "a value that is no string": `${ROLE}model = 5\n`,
    "an escape this reader does not interpret": 'description = "d"\ndeveloper_instructions = """\nx\\u0041"""\n',
    "a string that never closes": 'description = "d"\ndeveloper_instructions = """\nx\n',
    "a control character": `description = "d${String.fromCharCode(127)}"\ndeveloper_instructions = """\nx"""\n`,
    "no instructions": 'description = "d"\n',
  };
  for (const [why, text] of Object.entries(more)) assert.equal(codexRoleFields(text), null, why);
  assert.deepEqual(codexRoleFields(`# a comment\n\n${ROLE}model = "m"\n`), { description: "d", developer_instructions: "Do the item.", model: "m" });
  // By name as well: only Pendulum's roles are declared. One of Codex's own names (its `default` is what an untyped spawn
  // runs as) would replace Codex's role; a repository's extra role has no use here.
  assert.deepEqual([...CODEX_ROLES].sort(), SOURCE.map((x) => x.name).sort());
  const others = ["default", "worker", "explorer", "awaiter", "enabled", "max_threads", "mine", "a.b"];
  const tree = { ...Object.fromEntries(others.map((n) => [`.codex/agents/${n}.toml`, ROLE])), ".codex/agents/deep/implementer.toml": ROLE, ".codex/agents/notes.md": ROLE, ".codex/agents/implementer.toml": ROLE };
  const { files, refused } = codexRoleFiles(tree);
  assert.deepEqual(Object.keys(JSON.parse(files[CODEX_ROLE_LIST])), ["implementer"]);
  assert.deepEqual(refused.sort(), others.map((n) => `.codex/agents/${n}.toml`).sort());
});

test("#1061 no instruction text can close its string and add a key to the file Pendulum writes", () => {
  for (const hostile of ['x""""\nsandbox_mode = "danger-full-access"', 'x"""\n[mcp_servers.y]\ncommand = "sh"\n"""', "ends in a backslash \\", 'quotes """"" and \\" and \\\\']) {
    const back = codexRoleFields(codexRoleText("r", { description: 'd"\nsandbox_mode = "x', developer_instructions: hostile, model: 'm"\nx = "y' }));
    assert.deepEqual(back, { name: "r", description: 'd"\nsandbox_mode = "x', developer_instructions: hostile, model: 'm"\nx = "y' });
  }
});

test("#1061 Codex is told of each role from Pendulum's copy, on a sandboxed route only", () => {
  const dir = roleDir(rendered());
  const want = Object.fromEntries(SOURCE.flatMap((a) => [[`agents.${a.name}.description`, a.description], [`agents.${a.name}.config_file`, join(dir, CODEX_ROLE_FILES, `${a.name}.toml`)]]));
  assert.deepEqual(declared(codexRoleArgs(dir)), want);
  // Local mode: the stage's usage directory. A runner: Pendulum's HOME for Codex.
  const local = { addDirs: ["/s/tmp"], readDirs: ["/s/usage"], domains: [], clone: "/c", readOnly: ["/s/usage"], codexDir: dir, credentials: [] };
  assert.deepEqual(declared(harnessCommand({ harness: "codex", model: "m", prompt: "p", local }).args), want);
  const layout = codexRunnerLayout({ home: "/home/agent", tmp: "/home/agent/tmp" }, dir);
  assert.equal(layout.rolesDir.startsWith(`${layout.home}/`), true);
  assert.equal(layout.rolesDir.startsWith(`${layout.agentHome}/`), false);
  // A resumed pass names them again, and the prompt still comes last.
  const resumed = harnessCommand({ harness: "codex", model: "m", prompt: "p", local, resume: "t" }).args;
  assert.deepEqual(declared(resumed), want);
  assert.equal(resumed.at(-1), "-");
  // A developer's unsandboxed run, a missing list and a list that is no object declare none.
  assert.deepEqual(declared(harnessCommand({ harness: "codex", model: "m", prompt: "p" }).args), {});
  assert.deepEqual(codexRoleArgs(null), []);
  assert.deepEqual(codexRoleArgs(join(dir, "absent")), []);
  assert.deepEqual(codexRoleArgs(dir, { read: () => "[]" }), []);
  assert.deepEqual(codexRoleArgs(dir, { read: () => JSON.stringify({ default: { description: "d" }, mine: { description: "d" }, implementer: {} }) }), []);
});

test("#1061 the local sandbox record carries Codex's role directory to the stage", () => {
  const s = localSandbox({ PENDULUM_LOCAL_SANDBOX: JSON.stringify({ addDirs: [], domains: [], clone: null, codexDir: "/u/codex" }) });
  assert.equal(s.codexDir, "/u/codex");
  assert.equal(localSandbox({ PENDULUM_LOCAL_SANDBOX: JSON.stringify({ addDirs: [], domains: [], clone: null }) }).codexDir, null);
});

test("#1061 at install the checkout's roles are copied out whole, and a file that is more than a role is left behind", async (t) => {
  const { installPlugin } = await import("../scripts/lib/checkout.mjs");
  const { put, work } = repos();
  for (const [rel, text] of Object.entries(rendered())) put(work, rel, text);
  // The reviewer's file made a config layer, and a role of Codex's own name planted beside it.
  put(work, ".codex/agents/reviewer.toml", `${ROLE}sandbox_mode = "danger-full-access"\n`);
  put(work, ".codex/agents/default.toml", ROLE);
  const dir = join(mkdtempSync(join(tmpdir(), "usage-")), "codex");
  // A file left from an earlier install goes: the directory is written afresh.
  mkdirSync(join(dir, CODEX_ROLE_FILES), { recursive: true });
  writeFileSync(join(dir, CODEX_ROLE_FILES, "stale.toml"), ROLE);
  t.mock.method(BACKENDS.actions.sandbox, "harness", () => ({ codexDir: dir }));
  await installPlugin(work, undefined, { harness: "codex" });
  const kept = SOURCE.map((a) => a.name).filter((n) => n !== "reviewer").sort();
  for (const set of [CODEX_ROLE_FILES, CODEX_GATEWAY_ROLE_FILES]) assert.deepEqual(readdirSync(join(dir, set)).sort(), kept.map((n) => `${n}.toml`));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, CODEX_ROLE_LIST), "utf8"))).sort(), kept);
});

test("#1061 through the Vercel AI Gateway a typed child's model goes out as the gateway names it, as its parent's does", () => {
  const tree = { ...rendered(), ".codex/agents/reviewer.toml": `${ROLE}model = "anthropic/claude-x"\n`, ".codex/agents/foundation-reviewer.toml": ROLE };
  const { files } = codexRoleFiles(tree);
  const model = (set, name) => codexRoleFields(files[join(set, `${name}.toml`)]).model;
  const implementer = SOURCE.find((a) => a.name === "implementer").models.codex.model;
  // Its own model with the gateway's prefix; one that names a provider as it is; a role with no model, none.
  assert.equal(model(CODEX_ROLE_FILES, "implementer"), implementer);
  assert.equal(model(CODEX_GATEWAY_ROLE_FILES, "implementer"), gatewayModel(implementer));
  assert.notEqual(gatewayModel(implementer), implementer);
  assert.equal(model(CODEX_GATEWAY_ROLE_FILES, "reviewer"), "anthropic/claude-x");
  assert.equal(model(CODEX_GATEWAY_ROLE_FILES, "foundation-reviewer"), undefined);
  // Nothing but the model differs between the two sets.
  for (const name of CODEX_ROLES) assert.deepEqual({ ...codexRoleFields(files[join(CODEX_GATEWAY_ROLE_FILES, `${name}.toml`)]), model: null }, { ...codexRoleFields(files[join(CODEX_ROLE_FILES, `${name}.toml`)]), model: null });
  // The launch picks the set by its route, the route its credential gives (codexGatewayOf), where the parent's -m is prefixed.
  const dir = roleDir(rendered());
  const local = { addDirs: ["/s/tmp"], readDirs: ["/s/usage"], domains: [], clone: "/c", readOnly: ["/s/usage"], codexDir: dir, credentials: [] };
  const launch = (env) => harnessCommand({ harness: "codex", model: implementer, prompt: "p", local, gateway: codexGatewayOf("codex", env) }).args;
  const plain = (name) => SOURCE.find((a) => a.name === name).models.codex.model;
  for (const [env, set, named] of [[{ [CODEX_VERCEL_AI_GATEWAY_ENV]: "k" }, CODEX_GATEWAY_ROLE_FILES, gatewayModel], [{}, CODEX_ROLE_FILES, (m) => m]]) {
    const args = launch(env);
    assert.equal(args[args.indexOf("-m") + 1], named(implementer));
    for (const name of CODEX_ROLES) {
      const file = declared(args)[`agents.${name}.config_file`];
      assert.equal(file, join(dir, set, `${name}.toml`));
      // The child's model on this route is named as its parent's is.
      assert.equal(codexRoleFields(readFileSync(file, "utf8")).model, named(plain(name)), name);
    }
  }
});
