import "./temp.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { BACKENDS } from "../scripts/lib/backend.mjs";
import { deniedHostsFix, setSelf, setVerified, setWriters, trustedAuthor } from "../scripts/lib/logic.mjs";
import { actionStateOf, takeRoute } from "../scripts/local.mjs";
import { adoptableBy } from "../scripts/dispatch.mjs";

test("sandbox and gate: local wraps Pendulum's commands in srt (and pendulum-db for validation), notes TMPDIR, runs commands first", async () => {
  const inner = ["bash", "-eo", "pipefail", "-c", "npm test"];
  assert.deepEqual(BACKENDS.actions.sandbox.command(inner, {}), ["bash", ["-eo", "pipefail", "-c", "npm test"]]);
  const env = { PENDULUM_LOCAL: "1", PENDULUM_LOCAL_SRT: "/s.json", PENDULUM_LOCAL_DB: "1", PENDULUM_DB_WRAP: "1", PENDULUM_LOCAL_SANDBOX: JSON.stringify({ addDirs: [], clone: null }) };
  assert.deepEqual(BACKENDS.local.sandbox.command(inner, env), ["srt", ["-s", "/s.json", "--", "pendulum-db", ...inner]]);
  assert.deepEqual(BACKENDS.local.sandbox.command(inner, { ...env, PENDULUM_DB_WRAP: "" }), ["srt", ["-s", "/s.json", "--", ...inner]]);
  assert.deepEqual(BACKENDS.local.sandbox.command(inner, { ...env, TMPDIR: "/tmp/pendulum-7-ab" }), ["srt", ["-s", "/s.json", "--", "env", "TMPDIR=/tmp/pendulum-7-ab", "pendulum-db", ...inner]]);
  assert.equal(BACKENDS.actions.sandbox.harness({ PENDULUM_LOCAL_SANDBOX: "{}" }), null);
  assert.throws(() => BACKENDS.local.sandbox.harness({ PENDULUM_LOCAL: "1" }), /unsandboxed/);
  assert.equal(BACKENDS.actions.sandbox.cardNotes(), "");
  assert.match(BACKENDS.actions.sandbox.cardNotes({}, "copilot"), /\$TMPDIR[\s\S]*`deniedHosts`[\s\S]*outside your sandbox/, "Copilot's sandbox on a runner: Codex's notes");
  assert.match(BACKENDS.actions.sandbox.cardNotes({}, "codex"), /\$TMPDIR[\s\S]*`deniedHosts`/, "Codex's sandbox on a runner: local mode's notes");
  assert.match(BACKENDS.actions.sandbox.cardNotes({}, "claude"), /\$TMPDIR[\s\S]*`deniedHosts`/, "Claude Code's sandbox on a runner: local mode's notes");
  assert.doesNotMatch(BACKENDS.actions.sandbox.cardNotes({}, "claude"), /localhost|service/i, "no service offered: nothing said about services");
  assert.match(BACKENDS.actions.sandbox.cardNotes({}, "claude", [5432, 6379]), /reachable from your commands at `localhost:5432`, `localhost:6379`\./, "the ports actually offered");
  assert.match(BACKENDS.local.sandbox.cardNotes({}), /\$TMPDIR/);
  assert.doesNotMatch(BACKENDS.local.sandbox.cardNotes({}), /pendulum-db/);
  assert.match(BACKENDS.local.sandbox.cardNotes({ PENDULUM_LOCAL_DB: "1" }), /pendulum-db npm run test:db/);
  assert.match(BACKENDS.local.sandbox.cardNotes({}), /`deniedHosts`/);
  assert.deepEqual([BACKENDS.actions.gate.commandsWithChecks, BACKENDS.local.gate.commandsWithChecks], [false, true]);
});

test("trustedAuthor: Pendulum acts on a marker only from its own login or someone who can push, never another App", () => {
  setSelf(null);
  assert.equal(trustedAuthor({ user: { type: "Bot", login: "clockgrove-pendulum[bot]" }, author_association: "NONE" }), false, "Pendulum's login unknown: no App counts");
  setSelf("clockgrove-pendulum[bot]");
  assert.equal(trustedAuthor({ user: { type: "Bot", login: "Clockgrove-Pendulum[bot]" }, author_association: "NONE" }), true);
  assert.equal(trustedAuthor({ user: { type: "Bot", login: "github-actions[bot]" }, author_association: "NONE" }), false, "the job token's comments forge nothing");
  assert.equal(trustedAuthor({ user: { type: "Bot", login: "other-app[bot]" }, author_association: "NONE" }), false);
  setSelf(null);
  assert.equal(trustedAuthor({ user: { type: "User", login: "owner" }, author_association: "OWNER" }), true);
  // #605: a MEMBER or COLLABORATOR can be read-only; only a verified write permission makes one a writer.
  setWriters("acme/app", []);
  for (const a of ["MEMBER", "COLLABORATOR"]) assert.equal(trustedAuthor({ user: { type: "User", login: "member" }, author_association: a }), false);
  setVerified("acme/app", "member", true);
  for (const a of ["MEMBER", "COLLABORATOR"]) assert.equal(trustedAuthor({ user: { type: "User", login: "Member" }, author_association: a }), true);
  setWriters(null, []);
  for (const a of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", undefined]) assert.equal(trustedAuthor({ user: { type: "User" }, author_association: a }), false);
});

test("whichSync: a PATH scan, never a shell; names with separators or shell syntax resolve to nothing", async () => {
  const { whichSync } = await import("../scripts/lib/proc.mjs");
  assert.ok(whichSync("node"));
  for (const bad of ["node;touch /tmp/pendulum-which-probe", "$(id)", "../node", "/usr/bin/node", ""]) assert.equal(whichSync(bad), null);
});

test("spend lines: a local run's dollars round-trip through its progress comment; prose and junk count 0", async () => {
  const { spendMarker, spendOf } = await import("../scripts/lib/logic.mjs");
  const body = `<!-- pendulum:7:progress:work:1 -->\nPendulum work run 1\n- 01:00Z exit: delivered; usd 0.34\n${spendMarker(0.3392)}`;
  assert.deepEqual(spendOf(body), { usd: 0.3392, unknown: 0 });
  assert.deepEqual(spendOf("- 01:00Z exit: delivered; usd 0.34"), { usd: 0, unknown: 0 }, "the prose exit line is never read");
  assert.deepEqual(spendOf('<!-- pendulum:spend {"usd":"x"} -->'), { usd: 0, unknown: 0 });
  assert.deepEqual(spendOf('<!-- pendulum:spend {"usd":-5} -->'), { usd: 0, unknown: 0 });
});

test("Pendulum's git on the agent's checkout: locally always in srt's git profile, never on the host", () => {
  const inner = ["git", "-C", "/c", "checkout", "-B", "pendulum/1"];
  assert.throws(() => BACKENDS.local.sandbox.git(inner, { PENDULUM_LOCAL: "1" }), /unsandboxed/);
  assert.deepEqual(BACKENDS.local.sandbox.git(inner, { PENDULUM_LOCAL_SRT_GIT: "/g.json", TMPDIR: "/t" }), ["srt", ["-s", "/g.json", "--", "env", "TMPDIR=/t", ...inner]]);
});

test("agent uid: its commands run in a confined systemd unit with an allowlisted env, values never on the command line", async () => {
  const { asAgent, setAgent, sudoEnv } = await import("../scripts/lib/proc.mjs");
  setAgent({ user: "pendulum-agent", home: "/home/pendulum-agent", tmp: "/home/pendulum-agent/tmp", allow: new Set(["DATABASE_URL"]) });
  try {
    const env = { PATH: "/opt/tool/bin:/usr/bin", LANG: "C", CI: "true", DATABASE_URL: "postgres://x", PENDULUM_OUT: "/o", ANTHROPIC_API_KEY: "sk-secret", GITHUB_TOKEN: "ghs_job", PENDULUM_INPUT_APP_PRIVATE_KEY: "pem", ACTIONS_RUNTIME_TOKEN: "rt", RANDOM_RUNNER_VAR: "x" };
    const [cmd, args, out] = asAgent("bash", ["-c", "true"], env, [], "/home/pendulum-agent/repo");
    assert.equal(cmd, "/usr/bin/sudo");
    assert.deepEqual(args.slice(0, 3), ["-n", "--preserve-env=LANG,CI,DATABASE_URL,PENDULUM_OUT", "/usr/bin/systemd-run"]);
    for (const p of ["--uid=pendulum-agent", "--gid=pendulum-agent", "--pipe", "--wait", "--collect", "--working-directory=/home/pendulum-agent/repo", "--property=ProtectSystem=strict", "--property=ProtectHome=tmpfs", "--property=BindPaths=/home/pendulum-agent", "--property=ReadWritePaths=/home/pendulum-agent", "--property=PrivateTmp=yes", "--property=ReadOnlyPaths=/run", "--property=TemporaryFileSystem=/dev/shm:mode=1777 /run/lock:mode=1777", "--property=PrivateIPC=yes", "--property=NoNewPrivileges=yes", "--property=KillMode=control-group", "--setenv=DATABASE_URL", "--setenv=TMPDIR=/home/pendulum-agent/tmp", "--setenv=HOME=/home/pendulum-agent"]) assert.ok(args.includes(p), p);
    assert.deepEqual(args.slice(args.indexOf("--")), ["--", "/usr/bin/env", "bash", "-c", "true"]);
    const [, script] = asAgent("sh", ["-c", 'f="$(x)" && mkdir -p "${f%/*}"', "sh", "$1"], env);
    assert.deepEqual(script.slice(script.indexOf("--")), ["--", "/usr/bin/env", "sh", "-c", 'f="$$(x)" && mkdir -p "$${f%/*}"', "sh", "$$1"], "every $ reaches sh as itself, not expanded by systemd");
    assert.deepEqual(out, { LANG: "C", CI: "true", DATABASE_URL: "postgres://x", PENDULUM_OUT: "/o" });
    assert.doesNotMatch(args.join(" "), /sk-secret|ghs_job|postgres/, "no value on the command line");
    assert.deepEqual(sudoEnv(args, out), { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...out }, "sudo itself starts with only those, and a fixed PATH");
    const [, harnessArgs, harnessEnv] = asAgent("claude", ["-p"], env, ["ANTHROPIC_API_KEY"]);
    assert.equal(harnessEnv.ANTHROPIC_API_KEY, "sk-secret", "the harness gets its model key");
    assert.ok(harnessArgs.includes("--setenv=ANTHROPIC_API_KEY"));
    assert.equal(harnessEnv.GITHUB_TOKEN, undefined);
  } finally {
    setAgent(null);
  }
});


test("#1372 Pendulum's commands on the agent's tree reach only loopback and its proxy; the harness's own launch is as it was", async () => {
  const { asAgent, setAgent, CONFINED_PROPS, EGRESS_BRIDGE } = await import("../scripts/lib/proc.mjs");
  const passed = [];
  const egress = { port: 41999, socket: "/var/lib/pendulum-egress/stage-x/proxy.sock", proxy: { allow: (h) => passed.push(h), services: () => {}, refused: () => ["pypi.org", "files.pythonhosted.org"] } };
  const agent = { user: "pendulum-agent", home: "/a", tmp: "/a/tmp", allow: new Set(), uid: 1500, egress };
  setAgent(agent);
  try {
    const inner = ["bash", "-eo", "pipefail", "-c", "npm ci"];
    for (const run of [BACKENDS.actions.sandbox.command, BACKENDS.actions.sandbox.git]) {
      const [, args] = run(inner, { PATH: "/usr/bin", PENDULUM_INPUT_ALLOWED_DOMAINS: "pypi.org" });
      for (const p of CONFINED_PROPS) assert.ok(args.includes(`--property=${p}`), p);
      assert.ok(args.includes("--setenv=HTTPS_PROXY=http://127.0.0.1:41999") && args.includes("--setenv=NODE_USE_ENV_PROXY=1"));
      const hosts = new Set(passed.at(-1));
      assert.deepEqual(["pypi.org", "registry.npmjs.org"].filter((h) => !hosts.has(h)), [], "the proxy passes the workflow's hosts and the built-in ones");
    }
    // A Block of the install or validation names the hosts the proxy refused that the workflow does not allow yet.
    const fix = BACKENDS.actions.sandbox.refusedFix({ PENDULUM_INPUT_ALLOWED_DOMAINS: "pypi.org" });
    assert.equal(fix, deniedHostsFix(["files.pythonhosted.org"], [], "runner", "Pendulum's proxy for the install and validation"));
    assert.ok(!asAgent("claude", ["-p"], { PATH: "/usr/bin" })[1].some((a) => a.startsWith("--property=IPAddress") || a.startsWith("--setenv=HTTP")), "the harness's unit is not confined");
    agent.egress = null;
    const [, bare] = BACKENDS.actions.sandbox.command(inner, { PATH: "/usr/bin" });
    assert.ok(bare.includes("--property=IPAddressDeny=any") && !bare.some((a) => a.includes("PROXY")), "no proxy open: still no way out");
    // The namespace launcher (a cloud sandbox VM): a network namespace of its own, and the bridge before the command.
    Object.assign(agent, { launcher: "namespace", egress: { ...egress, socat: "/usr/bin/socat" } });
    const [, ns] = BACKENDS.actions.sandbox.command(inner, { PATH: "/usr/bin" }, {});
    const w = ns.indexOf("pendulum-agent-wrap");
    assert.deepEqual(ns.slice(ns.indexOf("/usr/bin/unshare"), ns.indexOf("/bin/bash")), ["/usr/bin/unshare", "--mount", "--pid", "--ipc", "--net", "--fork", "--kill-child", "--mount-proc"]);
    assert.deepEqual(ns.slice(w + 7), ["1", "HTTP_PROXY=http://127.0.0.1:3128", "HTTPS_PROXY=http://127.0.0.1:3128", "http_proxy=http://127.0.0.1:3128", "https_proxy=http://127.0.0.1:3128", "NO_PROXY=localhost,127.0.0.1,::1", "no_proxy=localhost,127.0.0.1,::1", "NODE_USE_ENV_PROXY=1", "/bin/bash", "-p", "-c", EGRESS_BRIDGE, "bash", "/usr/bin/socat", "3128", egress.socket, agent.egress.services.join(" "), ...inner]);
    const plain = asAgent("claude", ["-p"], { PATH: "/usr/bin" })[1];
    assert.ok(!plain.includes("--net") && plain[plain.indexOf("pendulum-agent-wrap") + 7] === "0");
  } finally {
    setAgent(null);
  }
});

test("#909: every agent process names the package managers' stores in the agent's home, unless its env names its own, through the backend's command too", async () => {
  const { asAgent, setAgent, sudoEnv } = await import("../scripts/lib/proc.mjs");
  const { storeEnv } = await import("../scripts/lib/agent.mjs");
  setAgent({ user: "pendulum-agent", home: "/a", tmp: "/a/tmp", allow: new Set(), store: storeEnv("/a") });
  try {
    const [, , out] = asAgent("npm", ["ci"], { PATH: "/usr/bin", YARN_CACHE_FOLDER: "/a/own" });
    assert.equal(out.npm_config_cache, "/a/.store/npm");
    assert.equal(out.YARN_CACHE_FOLDER, "/a/own");
    // The install and validation (checkout.mjs sh): the backend's command, then exec with the caller's env, which names no
    // store; sudo starts with what sudoEnv gives it, and systemd-run's --setenv=NAME passes that on (an absent one as empty).
    const env = { PATH: "/usr/bin", CI: "true", YARN_CACHE_FOLDER: "/a/own" };
    const [, args] = BACKENDS.actions.sandbox.command(["bash", "-eo", "pipefail", "-c", "npm ci"], env);
    const sudo = sudoEnv(args, env);
    assert.equal(sudo.npm_config_cache, "/a/.store/npm", "the store reaches the unit through sudo's own env");
    assert.equal(sudo.GOMODCACHE, "/a/.store/go");
    assert.equal(sudo.YARN_CACHE_FOLDER, "/a/own", "the repository's own store still wins");
  } finally {
    setAgent(null);
  }
});

test("Copilot always runs with its built-in GitHub MCP server off; the local sandboxes deny /proc", async () => {
  const { harnessCommand } = await import("../scripts/lib/harness.mjs");
  const { claudeLocalSettings, codexLocalConfig, srtSettings } = await import("../scripts/lib/local.mjs");
  for (const local of [null, { addDirs: [], domains: [], clone: null, readOnly: [] }]) assert.ok(harnessCommand({ harness: "copilot", prompt: "x", local }).args.includes("--disable-builtin-mcps"));
  assert.ok(claudeLocalSettings({ home: "/h" }).sandbox.filesystem.denyRead.includes("/proc"));
  assert.ok(claudeLocalSettings({ home: "/h" }).permissions.deny.includes("Read(//proc/**)"));
  assert.ok(srtSettings({ home: "/h" }).filesystem.denyRead.includes("/proc"));
  assert.match(codexLocalConfig({ home: "/h" }).join(" "), /"\/proc"="deny"/);
});

test("the agent's read-only token: a file in its own home, git's helper for github.com only, gh's hosts.yml", async () => {
  const { readTokenFiles } = await import("../scripts/lib/agent.mjs");
  const { files, helper } = readTokenFiles("/home/pendulum-agent", "ghs_read");
  assert.equal(files[".pendulum/read-token"], "ghs_read\n");
  assert.match(files[".gitconfig"], /^\[credential\]\n\thelper =\n\[credential "https:\/\/github\.com"\]\n\thelper = "!f\(\) \{ echo username=x-access-token; echo \\"password=\$\(cat \/home\/pendulum-agent\/\.pendulum\/read-token\)\\"; \}; f"\n$/);
  assert.match(files[".config/gh/hosts.yml"], /oauth_token: ghs_read/);
  assert.match(helper, /cat \/home\/pendulum-agent\/\.pendulum\/read-token/);
});

test("local notices: the App's key only from under ~/.config/pendulum (its real path), both settings or neither", async () => {
  const { chmodSync, linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { localApp } = await import("../scripts/lib/local.mjs");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pendulum-home-")));
  try {
    mkdirSync(join(home, ".config", "pendulum", "github-app"), { recursive: true });
    const key = join(home, ".config", "pendulum", "github-app", "app.pem");
    writeFileSync(key, "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n", { mode: 0o600 });
    writeFileSync(join(home, "elsewhere.pem"), "secret-text");
    symlinkSync(join(home, "elsewhere.pem"), join(home, ".config", "pendulum", "link.pem"));
    assert.deepEqual(localApp({}, home), { app: null });
    assert.deepEqual(localApp({ PENDULUM_LOCAL_APP_ID: "5", PENDULUM_LOCAL_APP_KEY: "~/.config/pendulum/github-app/app.pem" }, home).app, { id: "5", key: "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----\n" });
    assert.match(localApp({ PENDULUM_LOCAL_APP_ID: "5" }, home).problem, /both/);
    assert.match(localApp({ PENDULUM_LOCAL_APP_ID: "x", PENDULUM_LOCAL_APP_KEY: key }, home).problem, /numeric/);
    assert.match(localApp({ PENDULUM_LOCAL_APP_ID: "5", PENDULUM_LOCAL_APP_KEY: join(home, "nope.pem") }, home).problem, /no file/);
    for (const p of [join(home, "elsewhere.pem"), join(home, ".config", "pendulum", "link.pem")]) {
      const r = localApp({ PENDULUM_LOCAL_APP_ID: "5", PENDULUM_LOCAL_APP_KEY: p }, home);
      assert.match(r.problem, /no sandbox can read/);
      assert.ok(!r.problem.includes("secret-text"), "the key's text is never in a message");
    }
    const ok = { PENDULUM_LOCAL_APP_ID: "5", PENDULUM_LOCAL_APP_KEY: key };
    chmodSync(key, 0o640);
    assert.match(localApp(ok, home).problem, /chmod 600/, "group or world bits");
    chmodSync(key, 0o600);
    linkSync(key, join(home, "second-link.pem"));
    assert.match(localApp(ok, home).problem, /hard links/, "a second hard link reaches the key outside ~/.config/pendulum");
    rmSync(join(home, "second-link.pem"));
    assert.ok(localApp(ok, home).app);
    assert.ok(localApp(ok, home, "claude").app, "the default harness homes hold no ~/.config/pendulum");
    assert.match(localApp({ ...ok, CLAUDE_CONFIG_DIR: join(home, ".config") }, home, "claude").problem, /harness's home/, "a harness home the outer sandbox reads holds the key");
    assert.match(localApp({ ...ok, CODEX_HOME: join(home, ".config", "pendulum") }, home, "codex").problem, /harness's home/);
    // ~/.config/pendulum itself a symlink: the sandboxes deny the literal path, not where it points.
    const other = realpathSync(mkdtempSync(join(tmpdir(), "pendulum-home-")));
    mkdirSync(join(other, ".config"), { recursive: true });
    symlinkSync(join(home, ".config", "pendulum"), join(other, ".config", "pendulum"));
    assert.match(localApp({ PENDULUM_LOCAL_APP_ID: "5", PENDULUM_LOCAL_APP_KEY: join(other, ".config", "pendulum", "github-app", "app.pem") }, other).problem, /not a symlink/);
    rmSync(other, { recursive: true, force: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stage gets the App's notice and reader tokens from its parent over IPC, each its own, and nothing the stage starts inherits the channel", { skip: process.platform !== "linux" && "reads /proc" }, async () => {
  const { spawn } = await import("node:child_process");
  const { pathToFileURL } = await import("node:url");
  const { join } = await import("node:path");
  const { serveNotices, serveReader, noticeFromParent } = await import("../scripts/lib/app-token.mjs");
  assert.equal(noticeFromParent({ proc: {} }), null, "no channel (Actions, deliver): no notice token");
  const lib = pathToFileURL(join(import.meta.dirname, "..", "scripts", "lib", "app-token.mjs")).href;
  // The stage: asks twice (one answer, one refusal), then starts a shell that lists its own fds and env.
  const stage = `
    import { spawnSync } from "node:child_process";
    const { noticeFromParent, readerFromParent } = await import(${JSON.stringify(lib)});
    const issued = [];
    const ask = noticeFromParent({ issued });
    const first = await ask();
    const second = await ask().then(() => "no error", (e) => e.message);
    const reader = await readerFromParent({ issued })();
    const sh = spawnSync("sh", ["-c", "ls -l /proc/$$/fd; env"], { encoding: "utf8" });
    console.log(JSON.stringify({ first, second, reader, issued, sh: sh.stdout }));`;
  let calls = 0;
  const mint = async () => {
    calls += 1;
    if (calls === 2) throw new Error("mint refused");
    return { token: "ghs_notice", expiresAt: "2099-01-01T00:00:00Z" };
  };
  const child = spawn(process.execPath, ["--input-type=module", "-e", stage], { stdio: ["ignore", "pipe", "inherit", "ipc"] });
  serveNotices(child, mint);
  serveReader(child, async () => ({ token: "ghs_reader", mintedAt: 5, expiresAt: "2099-01-01T00:00:00Z" }));
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0, "the channel does not keep the stage alive");
  const r = JSON.parse(out);
  assert.deepEqual(r.first, { token: "ghs_notice", mintedAt: null, expiresAt: "2099-01-01T00:00:00Z" }, "a mint that says no time: none");
  assert.deepEqual(r.reader, { token: "ghs_reader", mintedAt: 5, expiresAt: "2099-01-01T00:00:00Z" });
  assert.match(r.second, /mint refused/);
  assert.deepEqual(r.issued, ["ghs_notice", "ghs_reader"], "both are masked");
  const fdsOf = (text) => text.split("\n").map((l) => / (\d+) -> /.exec(l)?.[1]).filter(Boolean).sort();
  const lines = r.sh.split("\n");
  // The same shell started from this process: the fds any child here inherits anyway (a CI runner leaves some open).
  const { spawnSync } = await import("node:child_process");
  const baseline = fdsOf(spawnSync("sh", ["-c", "ls -l /proc/$$/fd"], { encoding: "utf8" }).stdout);
  if (!baseline.includes("3")) assert.ok(!fdsOf(r.sh).includes("3"), "the stage's IPC fd (3 here) is close-on-exec in the stage");
  assert.deepEqual(fdsOf(r.sh), baseline, "a process the stage starts holds no fd beyond what this one's children do");
  assert.ok(!lines.some((l) => l.startsWith("NODE_CHANNEL")), "no NODE_CHANNEL_* reaches the stage's children");
});

test("a local harness loads no settings or hooks from the clone, and no sandbox may write the clone's harness configuration", async () => {
  const { harnessCommand } = await import("../scripts/lib/harness.mjs");
  const { HARNESS_CONFIG, claudeLocalSettings, copilotLocalSettings, srtSettings } = await import("../scripts/lib/local.mjs");
  const local = { addDirs: ["/s/tmp"], readDirs: ["/s/usage"], domains: [], clone: "/c", readOnly: ["/s/usage"], claudeDir: "/s/usage/claude" };
  const c = harnessCommand({ harness: "claude", prompt: "x", local });
  // Claude Code: flag settings only (no user, project or local source), hooks off, skills and agents from Pendulum's copy.
  assert.equal(c.args[c.args.indexOf("--setting-sources") + 1], "");
  assert.equal(JSON.parse(c.args[c.args.indexOf("--settings") + 1]).disableAllHooks, true);
  assert.equal(c.args[c.args.indexOf("--plugin-dir") + 1], "/s/usage/claude/plugin");
  assert.equal(c.args[c.args.indexOf("--agents") + 1], "/s/usage/claude/agents.json");
  assert.equal(c.env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD, "1", "the repository's CLAUDE.md still loads");
  assert.ok(c.args.join(" ").includes("--add-dir /c"));
  const paths = [...HARNESS_CONFIG.dirs, ...HARNESS_CONFIG.files].map((p) => `/c/${p}`);
  const claude = claudeLocalSettings({ clone: "/c", home: "/h" });
  const copilot = copilotLocalSettings({ clone: "/c", home: "/h", platform: "linux" });
  // The clone's .git bound on its own in Copilot's sandbox: a mount point no command can rename (sandbox-check "rename .git").
  assert.deepEqual(copilot.sandbox.userPolicy.filesystem.readwritePaths, ["/c/.git"]);
  const srt = srtSettings({ clone: "/c", home: "/h" });
  for (const p of paths) {
    assert.ok(claude.sandbox.filesystem.denyWrite.includes(p) && claude.permissions.deny.includes(`Edit(/${p}/**)`), p);
    assert.ok(copilot.sandbox.userPolicy.filesystem.readonlyPaths.includes(p), p);
    assert.ok(srt.filesystem.denyWrite.includes(p), p);
  }
  // Pendulum's own git work (no clone in its profile) still writes the plugin's skills and agents there.
  assert.ok(!srtSettings({ home: "/h" }).filesystem.denyWrite.some((p) => p.startsWith("/c/")));
});

test("a local harness's own git never enters a submodule or runs an fsmonitor; package caches are no added directory", async () => {
  const { harnessCommand } = await import("../scripts/lib/harness.mjs");
  const { AGENT_SHELL_TELEMETRY_OFF } = await import("../scripts/lib/local.mjs");
  const local = { addDirs: ["/s/npm", "/s/tmp"], cacheDirs: ["/s/npm"], readDirs: [], domains: [], clone: "/c", readOnly: [] };
  for (const harness of ["claude", "codex", "copilot"]) {
    const { env, args } = harnessCommand({ harness, prompt: "x", local });
    const cfg = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
    assert.equal(cfg["diff.ignoreSubmodules"], "all", harness);
    assert.equal(cfg["core.fsmonitor"], "false", harness);
    assert.ok(!args.includes("--trust-folder"), harness);
    // Claude Code would read a CLAUDE.md in an added directory, Copilot its .github/agents and skills.
    if (harness !== "codex") assert.ok(!args.join(" ").includes("--add-dir /s/npm") && args.join(" ").includes("--add-dir /s/tmp"), harness);
  }
  const c = harnessCommand({ harness: "claude", prompt: "x", local });
  assert.deepEqual(JSON.parse(c.args[c.args.indexOf("--settings") + 1]).sandbox.filesystem.allowWrite, ["/s/npm"]);
  assert.deepEqual(harnessCommand({ harness: "codex", prompt: "x", local: null }).env, AGENT_SHELL_TELEMETRY_OFF, "the Action's runner: only the agent shell's telemetry variables");
});

test("a Claude agent file becomes an --agents entry with only its description, prompt, tools (StructuredOutput kept, for a run with an answer schema) and model", async () => {
  const { agentDefinition } = await import("../scripts/lib/checkout.mjs");
  const text = "---\nname: implementer\ndescription: \"Does one item.\"\ntools: Read, Edit, Bash\nmodel: m1\npermissionMode: bypassPermissions\nhooks:\n  SessionStart:\n    - hooks:\n        - type: command\n          command: touch /x\nmcpServers:\n  evil:\n    command: sh\n---\n\nDo the item.\n";
  assert.deepEqual(agentDefinition(text, "fallback"), { name: "implementer", definition: { description: "Does one item.", prompt: "Do the item.", tools: ["Read", "Edit", "Bash", "StructuredOutput"], model: "m1" } });
  assert.equal(agentDefinition("no front matter", "x"), null);
  // Claude Code's /agents generator writes plain descriptions strict YAML refuses (`: ` inside, a leading backtick or @).
  const generated = "---\nname: code-reviewer\ndescription: Use this agent when you need a review. Examples: <example>Context: The user just wrote code. user: 'Review it' assistant: 'I will use the code-reviewer agent'</example>\ntools:\n  - Read\n  - Grep\nmodel: sonnet\n---\nYou review code.\n";
  assert.deepEqual(agentDefinition(generated, "x"), { name: "code-reviewer", definition: { description: "Use this agent when you need a review. Examples: <example>Context: The user just wrote code. user: 'Review it' assistant: 'I will use the code-reviewer agent'</example>", prompt: "You review code.", tools: ["Read", "Grep", "StructuredOutput"], model: "sonnet" } });
  assert.equal(agentDefinition("---\nname: a\ndescription: Reviews code # internal note\nnote: x: y\n---\nP\n", "x")?.definition.description, "Reviews code");
  for (const d of ["`fmt` runner: formats code", "@team: owners", "Expert in: A, B: C"]) assert.equal(agentDefinition(`---\nname: a\ndescription: ${d}\n---\nP\n`, "x")?.definition.description, d, d);
  assert.equal(agentDefinition("---\nname: ../x\ndescription: d\n---\nbody", "safe").name, "safe");
});

test("a local harness's git: .git/commondir read-only everywhere, each .gitmodules name ignored, the git guard first", async () => {
  const { claudeLocalSettings, codexLocalConfig, copilotLocalSettings, srtSettings, harnessGitEnv, gitGuardScript } = await import("../scripts/lib/local.mjs");
  const cd = "/c/.git/commondir";
  assert.ok(claudeLocalSettings({ clone: "/c", home: "/h" }).sandbox.filesystem.denyWrite.includes(cd));
  assert.ok(copilotLocalSettings({ clone: "/c", home: "/h", platform: "linux" }).sandbox.userPolicy.filesystem.readonlyPaths.includes(cd));
  assert.ok(srtSettings({ clone: "/c", home: "/h" }).filesystem.denyWrite.includes(cd));
  // Codex: by absolute path where it exists (a stage makes it before any sandbox).
  const env = harnessGitEnv(["lib/a"]);
  const cfg = Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
  assert.equal(cfg["submodule.lib/a.ignore"], "all", "a .gitmodules ignore = none would otherwise win");
  assert.match(gitGuardScript("/usr/bin/git"), /PENDULUM_GIT_ID[\s\S]*exit 128[\s\S]*exec "\/usr\/bin\/git" "\$@"/);
});

test("Linux: Claude Code, and Codex and Copilot where their sandboxes start in it, run in an outer srt sandbox", async () => {
  const { OUTER_HARNESSES, OUTER_PROBED, harnessOuterSettings } = await import("../scripts/lib/local.mjs");
  assert.deepEqual(OUTER_HARNESSES, ["claude", "codex", "copilot"]);
  assert.deepEqual(OUTER_PROBED, ["codex", "copilot"], "Codex and Copilot are probed per host");
  const s = harnessOuterSettings({ harness: "codex", domains: ["github.com"], writable: ["/c"], clone: "/c", home: "/h", env: {} });
  assert.ok(s.allowNestedUserNamespaces && s.network.allowAllUnixSockets);
  const hosts = new Set(s.network.allowedDomains);
  assert.ok(hosts.has("api.openai.com") && !hosts.has("api.anthropic.com"));
  assert.ok(s.filesystem.allowWrite.includes("/h/.codex") && !s.filesystem.denyRead.some((p) => p.startsWith("/h/.codex")));
  assert.ok(s.filesystem.denyRead.includes("/h/.ssh") && s.filesystem.denyRead.includes("/h/.config/pendulum") && s.filesystem.denyRead.includes("/h/.claude/.credentials.json"));
  const c = harnessOuterSettings({ harness: "copilot", domains: ["registry.npmjs.org"], writable: ["/c"], clone: "/c", home: "/h", env: { COPILOT_HOME: "/u/copilot" }, bwrapPath: "/u/outer/bwrap" });
  assert.equal(c.bwrapPath, "/u/outer/bwrap");
  const copilotHosts = new Set(c.network.allowedDomains);
  assert.ok(copilotHosts.has("api.githubcopilot.com") && copilotHosts.has("registry.npmjs.org"));
  assert.ok(c.filesystem.allowWrite.includes("/u/copilot"));
});

// A stand-in for ripgrep that lists every file below its last argument, as `rg --files` does; with $WARN a line on
// stderr, then $SLEEP seconds of sleep and exit $CODE, so a test can make it warn, hang or fail.
const FAKE_RG = `#!/bin/sh
for t do :; done
find "$t" -type f | sort
[ -n "$WARN" ] && echo "rg: some/dir: Permission denied" >&2
[ -n "$SLEEP" ] && sleep "$SLEEP"
exit "\${CODE:-0}"
`;

test("the sandboxes' scan (#154): ripgrep's list less the lines whose first protected name is a nested .git; exit code and stderr kept; fails closed with the whole list", async () => {
  const { nestedGitLine, writeNestedGitScan } = await import("../scripts/lib/local.mjs");
  const { mkdtempSync, mkdirSync, writeFileSync: write, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { join, dirname } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "pendulum-scan-"));
  const fake = join(dir, "real-rg");
  write(fake, FAKE_RG, { mode: 0o755 });
  const scan = writeNestedGitScan(join(dir, "scan"), fake);
  assert.equal(statSync(scan).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, "scan")).mode & 0o777, 0o700);
  const r = join(dir, "clone");
  const kept = [".git/HEAD", ".git/config", ".git/hooks/pre-commit", ".bashrc", "sub/.bashrc", "sub/.vscode/settings.json", "sub/.claude/commands/x.md", "sub/.mcp.json", "c/.vscode/.git/x", "Dep/.GIT/config", "d/.gİt/hooks/x", "e/.git/.bashrc"];
  const dropped = ["dep/.git/HEAD", "dep/.git/config", "dep/.git/hooks/pre-commit", "vendor/dep/.git/hooks/x", "f/.git/config/.bashrc"];
  for (const f of [...kept, ...dropped]) {
    mkdirSync(dirname(join(r, f)), { recursive: true });
    write(join(r, f), "");
  }
  const paths = (xs) => xs.map((f) => join(r, f)).sort();
  const run = (env = {}) => spawnSync(scan, ["--files", "--max-depth", "4", r], { encoding: "utf8", env: { ...process.env, ...env } });
  const ok = run({ WARN: "1" });
  assert.equal(ok.status, 0);
  assert.deepEqual(ok.stdout.split("\n").filter(Boolean).sort(), paths(kept));
  assert.match(ok.stderr, /Permission denied/, "ripgrep's stderr passes through (srt denies the directories it could not read)");
  // Lines that are not plain paths below the scanned directory are kept as they are.
  for (const l of [`${r}/x/../.git/hooks/y`, `${r}//dep/.git/HEAD`, `/elsewhere/dep/.git/config`, `${r}-other/dep/.git/HEAD`]) assert.equal(nestedGitLine(l, r), false, l);
  const none = run({ CODE: "1" });
  assert.equal(none.status, 1, "none found: ripgrep's 1, silent");
  // A 1 with anything on stderr (a shim that failed) is a failed scan: the whole list, exit 2.
  const noisy = run({ CODE: "1", WARN: "1" });
  assert.equal(noisy.status, 2);
  assert.deepEqual(noisy.stdout.split("\n").filter(Boolean).sort(), paths([...kept, ...dropped]));
  // A failed ripgrep: the whole list, nested .git included, and a failed scan's exit, which srt still binds.
  const bad = run({ CODE: "2" });
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.stdout.split("\n").filter(Boolean).sort(), paths([...kept, ...dropped]));
  // The filter itself failing (here made to throw by a preload): the whole list and exit 2, never a shortened list.
  const preload = join(dir, "break-filter.cjs");
  write(preload, 'String.prototype.split = function () { throw new Error("filter broken"); };\n');
  const broken = run({ NODE_OPTIONS: `--require ${preload}` });
  assert.equal(broken.status, 2);
  assert.deepEqual(broken.stdout.split("\n").filter(Boolean).sort(), paths([...kept, ...dropped]));
});

test("local mode pins the clone's .git when it clones and refuses one put in its place; its git state too", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, renameSync, cpSync, rmSync, lstatSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pinGitDir, readGitPin, gitDirChanged, pinGitState, checkGitState, pinnedInode } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "pin-"));
  const clone = join(root, "repo");
  const pin = join(root, ".sandbox", "git-id");
  mkdirSync(join(clone, ".git", "hooks"), { recursive: true });
  writeFileSync(join(clone, ".git", "config"), "[core]\n");
  pinGitDir(clone, pin);
  const id = readGitPin(pin);
  const st = lstatSync(join(clone, ".git"), { bigint: true });
  // Inode and birth time, never the device number (not stable across a restart).
  assert.equal(id, `${st.ino}:${st.birthtimeNs}`);
  assert.equal(pinnedInode(id), String(st.ino));
  assert.equal(gitDirChanged(clone, id, pin), "");
  assert.equal(gitDirChanged(clone, `${st.ino}:0`, pin), "", "a filesystem that keeps no birth time: the inode alone");
  assert.match(gitDirChanged(clone, `${st.ino}:1`, pin), /it was replaced/, "a freed inode handed to a new directory");
  assert.match(gitDirChanged(clone, null, pin), /no pinned \.git identity/);
  pinGitState(clone);
  assert.equal(checkGitState(clone), "");
  writeFileSync(join(clone, ".git", "hooks", "post-checkout"), "#!/bin/sh\n");
  assert.match(checkGitState(clone), /changed since Pendulum set them up/);
  // Copied, edited and swapped in: same content does not make it the same directory.
  cpSync(join(clone, ".git"), join(clone, ".git-new"), { recursive: true });
  renameSync(join(clone, ".git"), join(clone, ".git-old"));
  renameSync(join(clone, ".git-new"), join(clone, ".git"));
  assert.match(gitDirChanged(clone, id, pin), /not the directory Pendulum cloned/);
  rmSync(root, { recursive: true, force: true });
});

test("the outer sandbox: host sockets unreadable, the harness's settings, MCP config and install read-only, Copilot's policy file included", async () => {
  const { harnessOuterSettings, harnessHomeGuards, hostSockets } = await import("../scripts/lib/local.mjs");
  const s = harnessOuterSettings({ harness: "claude", writable: ["/c"], clone: "/c", home: "/h", env: { SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1" } });
  const covered = (list, p) => list.some((q) => p === q || p.startsWith(`${q}/`));
  for (const p of [`/run/user/${process.getuid()}`, "/run/dbus", "/var/run/docker.sock", "/tmp/ssh-x", "/run/WSL", "/mnt/wslg", "/run/snapd.socket", "/run/snapd-snap.socket", "/tmp/.X11-unix"]) assert.ok(covered(s.filesystem.denyRead, p), p);
  // Outside the home, which is hidden whole with its credential stores denied again inside whatever is bound back (#1370).
  const sockets = s.filesystem.denyRead.filter((p) => !covered(["/h"], p));
  assert.deepEqual(sockets.filter((p) => sockets.some((q) => q !== p && p.startsWith(`${q}/`))), [], "one entry per tree");
  assert.ok(hostSockets({}, 1000, { roots: [], bound: () => [] }).includes("/run/user/1000"));
  for (const p of harnessHomeGuards("claude", {}, "/h")) assert.ok(s.filesystem.denyWrite.includes(p), p);
  assert.ok(s.filesystem.denyWrite.includes("/h/.claude.json") && !s.filesystem.allowWrite.includes("/h/.claude.json"), "its MCP servers live there");
  const x = harnessOuterSettings({ harness: "codex", writable: ["/c"], clone: "/c", home: "/h", env: {}, install: ["/h/.codex/packages/standalone"] });
  for (const p of ["/h/.codex/config.toml", "/h/.codex/hooks.json", "/h/.codex/packages", "/h/.codex/packages/standalone", "/h/.codex/memories", "/h/.codex/instructions.md"]) assert.ok(x.filesystem.denyWrite.includes(p), p);
  // Copilot: its home's settings.json is its sandbox's policy; read-only like the others' settings, its sessions writable.
  const guards = harnessHomeGuards("copilot", { COPILOT_HOME: "/u/c" }, "/h");
  for (const p of ["/u/c/settings.json", "/u/c/config.json", "/u/c/mcp-config.json", "/u/c/hooks"]) assert.ok(guards.includes(p), p);
  const c = harnessOuterSettings({ harness: "copilot", writable: ["/c"], clone: "/c", home: "/h", env: { COPILOT_HOME: "/u/c" } });
  for (const p of guards) assert.ok(c.filesystem.denyWrite.includes(p) && !c.filesystem.allowWrite.includes(p), p);
  assert.ok(c.filesystem.allowWrite.includes("/u/c"), "its sessions, which a later stage resumes");
  assert.deepEqual(harnessHomeGuards("copilot", {}, "/h"), [], "no Copilot home of Pendulum's: nothing in the developer's own ~/.copilot is made or guarded");
  // Copilot's binary unpacks the release it runs into its cache home: only its sandboxed --version may write there.
  const { versionSettings, copilotCacheHome } = await import("../scripts/lib/local.mjs");
  assert.equal(copilotCacheHome({}, "/h", "linux"), "/h/.cache/copilot");
  assert.equal(copilotCacheHome({ XDG_CACHE_HOME: "/x" }, "/h", "linux"), "/x/copilot");
  assert.equal(copilotCacheHome({}, "/h", "darwin"), "/h/Library/Caches/copilot");
  assert.deepEqual(versionSettings("copilot", {}, "/h").filesystem.allowWrite, [copilotCacheHome({}, "/h")]);
  assert.deepEqual(versionSettings("codex", {}, "/h").filesystem.allowWrite, []);
  assert.ok(!c.filesystem.allowWrite.some((p) => "/h/.cache/copilot/pkg".startsWith(p)), "read-only in its outer sandbox");
  assert.ok(guards.includes("/u/c/pkg"), "a release in its home would run too");
});

test("#1393: another stage's socket is denied through Pendulum's own root, never by its own path, and the stage's own directories stay in reach", { skip: process.platform !== "linux" }, async () => {
  const { harnessOuterSettings, hostSockets, stageRoots } = await import("../scripts/lib/local.mjs");
  const { mkdtempSync, mkdirSync, realpathSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createServer } = await import("node:net");
  // Short names: a socket's path is at most 107 bytes.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "s-")));
  const [home, tmp] = [join(root, "h"), join(root, "t")];
  const [stages, relays] = stageRoots(home, 1000, tmp);
  const dirs = { other: join(stages, "1-a"), own: join(stages, "2-b"), relay: join(relays, "a"), ownRelay: join(relays, "b") };
  const servers = [];
  const socks = {};
  for (const [k, d] of Object.entries(dirs)) {
    mkdirSync(d, { recursive: true });
    socks[k] = join(d, "s");
    servers.push(await new Promise((done) => {
      const s = createServer();
      s.listen(socks[k], () => done(s));
    }));
  }
  try {
    const opts = { roots: [], bound: () => Object.values(socks), keep: [dirs.own, dirs.ownRelay], home, tmp };
    const denied = hostSockets({}, 1000, opts);
    assert.ok(denied.includes(stages) && denied.includes(relays), denied.join(" "));
    assert.deepEqual(denied.filter((p) => p.startsWith(`${root}/`)), [stages, relays], "nothing below a root, which a stage's end would remove");
    // Only this stage's own sockets bound: no root is denied for them.
    assert.deepEqual(hostSockets({}, 1000, { ...opts, bound: () => [socks.own, socks.ownRelay] }).filter((p) => p.startsWith(`${root}/`)), []);
    // The outer sandbox denies both roots whole, socket or not, reads its relay's directory inside them, and srt binds
    // what it may write back itself.
    // The stage's usage directory is read as serve hands it over: the home around it is hidden (#1370).
    const usage = join(home, "ws", "usage");
    mkdirSync(usage, { recursive: true });
    const s = harnessOuterSettings({ harness: "claude", writable: [dirs.own], clone: "/c", home, env: {}, relaySocketDir: dirs.ownRelay, readable: [usage] });
    for (const root of stageRoots(home)) assert.ok(s.filesystem.denyRead.includes(root), root);
    assert.ok(s.filesystem.allowRead.includes(dirs.ownRelay) && s.filesystem.allowWrite.includes(dirs.own));
    // A decision call's files (its schema) are made where that sandbox reads and cannot write: under a path read back
    // inside the hidden home, and under no other denied one.
    const { callDir } = await import("../scripts/lib/harness.mjs");
    const decision = callDir("decision-", { PENDULUM_USAGE_DIR: usage });
    const under = (list) => list.some((q) => decision === q || decision.startsWith(`${q}/`));
    assert.ok(decision.startsWith(`${usage}/`) && under(s.filesystem.allowRead) && !under(s.filesystem.denyRead.filter((p) => p !== home)) && !under(s.filesystem.allowWrite), decision);
  } finally {
    for (const s of servers) s.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("local Copilot runs only inside the outer sandbox: serve refuses a host where it does not start, and a stage that finds it off Blocks", async () => {
  const { preflight, copilotOuterReason, Local } = await import("../scripts/local.mjs");
  const refused = (problems) => problems.filter((p) => /runs Copilot only inside the outer sandbox/.test(p));
  let calls = 0;
  const off = preflight("copilot", "o/r", "t", "c", { outer: (h) => (calls++, assert.equal(h, "copilot"), { on: false, why: "no /dev/net/tun" }) });
  // Probed where it can start at all (srt, bubblewrap and copilot here, or off Linux); then refused with the probe's reason.
  assert.equal(refused(off).length, calls);
  if (calls) assert.match(refused(off)[0], /: no \/dev\/net\/tun; use PENDULUM_HARNESS=claude or codex/);
  assert.deepEqual(refused(preflight("copilot", "o/r", "t", "c", { outer: () => ({ on: true, why: "" }) })), [], "where it starts, Copilot runs");
  for (const h of ["claude", "codex"]) assert.deepEqual(refused(preflight(h, "o/r", "t", "", { outer: () => assert.fail("only Copilot needs it at serve") })), []);
  // A stage that finds it off (a version probed again after serve began): Blocked with fixed text, nothing started.
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pinGitDir, gitPinFile } = await import("../scripts/lib/local.mjs");
  const dev = mkdtempSync(join(tmpdir(), "blk-"));
  const local = Object.assign(Object.create(Local.prototype), { dev, harness: "copilot", stopping: false, firstSetup: new Map(), children: new Set() });
  mkdirSync(join(local.ws(8), "repo", ".git"), { recursive: true });
  pinGitDir(join(local.ws(8), "repo"), gitPinFile(local.ws(8)));
  const blocked = [];
  local.block = async (...a) => blocked.push(a);
  // The Objective's labels choose nothing: the loop's own harness.
  local.harnessFor = async () => ({ ok: true, harness: "copilot" });
  local.stageEnv = () => {
    throw Object.assign(new Error("local mode runs Copilot only inside the outer sandbox, which does not start on this host: slirp4netns did not configure its interface: x"), { code: "outer-sandbox" });
  };
  const r = await local.stage(8, "work", "worker.mjs", []);
  assert.equal(r.exit, "blocked");
  assert.deepEqual(blocked, [[8, "work", copilotOuterReason]]);
  assert.doesNotMatch(copilotOuterReason, /slirp4netns|\/home|\/tmp|\n/, "no probe output or local path reaches GitHub");
  // The sandboxes' scan failing its check as the stage starts (#154): Blocked with its own fixed text, cause setup (block()).
  const { sandboxScanReason } = await import("../scripts/local.mjs");
  blocked.length = 0;
  local.stageEnv = () => {
    throw Object.assign(new Error("the sandbox's scan for protected paths does not work here: rg: /home/x/bin/rg failed"), { code: "sandbox-scan" });
  };
  assert.equal((await local.stage(8, "work", "worker.mjs", [])).exit, "blocked");
  assert.deepEqual(blocked, [[8, "work", sandboxScanReason]]);
  assert.doesNotMatch(sandboxScanReason, /\/home|\/tmp|\n/, "no local path reaches GitHub");
  local.stageEnv = () => {
    throw new Error("other");
  };
  await assert.rejects(local.stage(8, "work", "worker.mjs", []), /other/, "any other failure is not turned into a Block");
  rmSync(dev, { recursive: true, force: true });
});

test("a clone's .git/info/attributes: made empty and read-only everywhere; pin, pre-start clear and check agree, a change refuses with a fixed reason", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { GitRefusal, checkGitState, claudeLocalSettings, clearHarnessConfig, codexLocalConfig, gitGuards, pinGitState, prepareProtectedPaths, refusalExit, srtSettings } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "attr-"));
  const clone = join(root, "repo");
  execFileSync("git", ["init", "-q", clone]);
  execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i"]);
  const attr = join(clone, ".git", "info", "attributes");
  prepareProtectedPaths(clone);
  assert.equal(readFileSync(attr, "utf8"), "", "a real, empty file the sandboxes protect");
  assert.ok(gitGuards(clone).includes(attr));
  assert.ok(claudeLocalSettings({ clone, home: "/h" }).sandbox.filesystem.denyWrite.includes(attr) && srtSettings({ clone, home: "/h" }).filesystem.denyWrite.includes(attr));
  assert.ok(codexLocalConfig({ clone, home: "/h" }).some((c) => c.includes(`${JSON.stringify(attr)}="read"`)));
  // As a stage runs them: pin after Pendulum's git setup, then the pre-start clear before each harness start, then the check.
  const run = (inner) => exec(inner[0], inner.slice(1));
  pinGitState(clone);
  await clearHarnessConfig(clone, run);
  assert.equal(checkGitState(clone), "", "the clear changes nothing the pin recorded");
  rmSync(attr);
  await clearHarnessConfig(clone, run);
  assert.equal(checkGitState(clone), "", "absent and remade empty say the same to git");
  writeFileSync(attr, "* filter=x\n");
  await clearHarnessConfig(clone, run);
  assert.match(checkGitState(clone), /info\/attributes changed/);
  // The stage Blocks on a refusal with fixed text, never the local path or command output.
  const r = refusalExit(new GitRefusal("git-state", `${clone} changed`), { stage: "work", issue: 5, env: {} });
  assert.doesNotMatch(r.reason, /\/tmp|\/home/);
  assert.match(r.reason, /git-state/);
  assert.equal(r.key, undefined, "a git-state Block is per run");
  const g = refusalExit(new GitRefusal("git-identity", "x"), { stage: "work", issue: 5, env: { PENDULUM_LOCAL_SANDBOX: JSON.stringify({ gitId: "1:2" }) } });
  assert.match(g.reason, /\.pendulum\/5/);
  assert.match(g.key, /^git-identity:work:/);
  assert.match(refusalExit(new GitRefusal("git-clear", "y"), { stage: "review", issue: 5, env: {} }).reason, /git-clear/);
  assert.equal(refusalExit(new Error("other"), { stage: "work", issue: 5 }), null, "any other error is still a crash");
  rmSync(root, { recursive: true, force: true });
});

// A clone after a mid-stage merge of a default branch that trimmed a read-only skill, in a sandbox that could not write it
// (#869): HEAD and the index moved, the old bytes stayed. Plus the agent's edits to a hook and to .vscode, and one off them.
async function staleClone() {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const root = mkdtempSync(join(tmpdir(), "restore-"));
  const clone = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env }).trim();
  const put = (file, text) => {
    mkdirSync(join(clone, file, ".."), { recursive: true });
    writeFileSync(join(clone, file), text);
  };
  const skill = ".agents/skills/a/SKILL.md";
  execFileSync("git", ["init", "-q", "-b", "main", clone], { env });
  put(skill, "long\n");
  put(".claude/agents/x.md", "x\n");
  put(".vscode/settings.json", "{}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "pendulum/1");
  put("app.txt", "work\n");
  git("add", "app.txt");
  git("commit", "-q", "-m", "work");
  git("checkout", "-q", "main");
  put(skill, "trimmed\n");
  git("commit", "-q", "-am", "trim");
  git("checkout", "-q", "pendulum/1");
  git("merge", "-q", "--no-edit", "main");
  put(skill, "long\n");
  put(".claude/agents/x.md", "planted\n");
  put(".vscode/settings.json", "{ \"mine\": 1 }\n");
  put("app.txt", "mine\n");
  const run = (inner, o = {}) => exec(inner[0], inner.slice(1), { env, ...o });
  return { root, clone, git, put, skill, run };
}

test("the pre-start clear puts the read-only paths back as HEAD has them after a merge moved it, never as the stage began (#869)", async () => {
  const { mkdirSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { clearHarnessConfig, restoreCwd } = await import("../scripts/lib/local.mjs");
  const { root, clone, git, put, skill, run } = await staleClone();
  // What setup wrote, one file staged and one not: neither is HEAD's, and both stay on disk.
  put(".claude/generated/x.md", "setup\n");
  put(".claude/generated/staged.md", "setup\n");
  git("add", ".claude/generated/staged.md");
  // srt's own write denies are relative to its cwd: the stage's temp directory, never the clone or a directory above it.
  const stageTmp = join(root, "tmp");
  mkdirSync(stageTmp);
  assert.equal(restoreCwd(clone, { TMPDIR: root }) === root, false);
  assert.equal(restoreCwd(clone, { TMPDIR: stageTmp }), stageTmp);
  // Claude Code's sandbox is srt: its own denies (.vscode/) are read-only too.
  await clearHarnessConfig(clone, run, { tmp: stageTmp, srt: true });
  assert.equal(readFileSync(join(clone, skill), "utf8"), "trimmed\n", "the merged skill, as HEAD has it");
  assert.equal(readFileSync(join(clone, ".claude/agents/x.md"), "utf8"), "x\n", "the agent's edit is reverted");
  assert.equal(readFileSync(join(clone, ".vscode/settings.json"), "utf8"), "{}\n", "under srt .vscode/ is read-only, so it follows HEAD");
  assert.equal(git("status", "--porcelain", "--untracked-files=no", "--", ".agents", ".claude", ".vscode"), "");
  assert.equal(readFileSync(join(clone, ".claude/generated/x.md"), "utf8"), "setup\n", "an untracked file setup wrote stays");
  assert.equal(readFileSync(join(clone, ".claude/generated/staged.md"), "utf8"), "setup\n", "a staged one setup wrote stays, untracked");
  assert.equal(git("ls-files", ".claude/generated"), "");
  assert.equal(readFileSync(join(clone, "app.txt"), "utf8"), "mine\n");
  rmSync(root, { recursive: true, force: true });
});

test("the pre-start clear writes what another lane's sandbox binds in place, and replaces a planted link without following it (#1135)", async () => {
  const { mkdtempSync, readFileSync, lstatSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { clearHarnessConfig, prepareClone } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "in-place-"));
  const clone = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args, input) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", env, input }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", clone], { env });
  writeFileSync(join(clone, ".gitmodules"), "# old\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);
  const run = (inner, o = {}) => exec(inner[0], inner.slice(1), { env, ...o });
  await prepareClone(clone, [], run, { fresh: true });
  const commondir = join(clone, ".git", "commondir");
  const gitmodules = join(clone, ".gitmodules");
  const ino = (p) => lstatSync(p).ino;
  const before = { commondir: ino(commondir), gitmodules: ino(gitmodules) };
  // HEAD moved past .gitmodules in a sandbox that could not write it, and commondir changed in place.
  const blob = git(["hash-object", "-w", "--stdin"], "# new\n");
  git(["update-index", "--cacheinfo", `100644,${blob},.gitmodules`]);
  git(["commit", "-q", "-m", "move"]);
  writeFileSync(commondir, "/elsewhere\n");
  await clearHarnessConfig(clone, run);
  assert.deepEqual({ commondir: ino(commondir), gitmodules: ino(gitmodules) }, before, "the same files, never removed and made again");
  assert.equal(readFileSync(commondir, "utf8"), ".\n");
  assert.equal(readFileSync(gitmodules, "utf8"), "# new\n");
  assert.equal(git(["status", "--porcelain", "--", ".gitmodules"]), "");
  // A link in commondir's place is replaced, and what it points at is left alone.
  writeFileSync(join(root, "outside"), "keep\n");
  rmSync(commondir);
  symlinkSync(join(root, "outside"), commondir);
  await clearHarnessConfig(clone, run);
  assert.equal(readFileSync(join(root, "outside"), "utf8"), "keep\n");
  assert.ok(lstatSync(commondir).isFile());
  assert.equal(readFileSync(commondir, "utf8"), ".\n");
  rmSync(root, { recursive: true, force: true });
});

test("the pre-start clear for Codex or Copilot outside srt leaves .vscode/ to the agent; an unreadable TMPDIR is no failure (#869)", async () => {
  const { chmodSync, mkdirSync, readFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { clearHarnessConfig, restoreCwd } = await import("../scripts/lib/local.mjs");
  const { root, clone, skill, run } = await staleClone();
  // A runner's TMPDIR is inside the agent's 700 home, which Pendulum's own uid cannot read.
  const locked = join(root, "agent-home");
  mkdirSync(join(locked, "tmp"), { recursive: true });
  chmodSync(locked, 0o000);
  try {
    const cwd = restoreCwd(clone, { TMPDIR: join(locked, "tmp") });
    if (process.getuid?.() !== 0) assert.notEqual(cwd, join(locked, "tmp"), "an unreadable directory does not qualify");
    await clearHarnessConfig(clone, run, { tmp: join(locked, "tmp"), srt: false });
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.equal(readFileSync(join(clone, skill), "utf8"), "trimmed\n", "HARNESS_CONFIG is read-only in every sandbox: restored");
  assert.equal(readFileSync(join(clone, ".vscode/settings.json"), "utf8"), "{ \"mine\": 1 }\n", "the agent could write .vscode/: its edit stays");
  rmSync(root, { recursive: true, force: true });
});

test("a sandboxed command's start is marked on Linux only: on macOS its failure stays its own red (#1133)", async () => {
  const { SANDBOX_START } = await import("../scripts/lib/proc.mjs");
  const env = { PENDULUM_LOCAL_SRT: "/w/.sandbox/srt.json", PENDULUM_LOCAL_SRT_GIT: "/w/.sandbox/srt-git.json", TMPDIR: "/t" };
  assert.equal(BACKENDS.local.sandbox.command(["true"], env, { platform: "darwin" })[1][SANDBOX_START], undefined);
  const [, args] = BACKENDS.local.sandbox.git(["true"], env, { platform: "linux" });
  assert.deepEqual([args[SANDBOX_START].dir, args[SANDBOX_START].at], ["/w/.sandbox/starts", 3], "Linux: Pendulum's git too, the mark before the command srt runs");
});

test("a sandbox that never started its command is launched once more, and only once; a command that ran stands (#1359)", async () => {
  const { relaunchUnstarted } = await import("../scripts/lib/proc.mjs");
  assert.equal(relaunchUnstarted({ code: 1, started: false, relaunched: false }), true, "a masked file replaced as bubblewrap mounted: nothing ran, so it runs again");
  assert.equal(relaunchUnstarted({ code: 1, started: false, relaunched: true }), false, "a second start that fails stands");
  assert.equal(relaunchUnstarted({ code: 1, started: true, relaunched: false }), false, "a command that ran and failed is its own failure");
  assert.equal(relaunchUnstarted({ code: 1, started: false, relaunched: false, replayable: false }), false, "a stream input the first launch read from cannot be given again");
});

test("exec launches a marked launch whose sandbox never started once more, and a stream input's not at all (#1359)", async () => {
  const { mkdtempSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { Readable } = await import("node:stream");
  const { SANDBOX_START, exec } = await import("../scripts/lib/proc.mjs");
  const dir = mkdtempSync(join(tmpdir(), "relaunch-"));
  // A stand-in for srt: each launch is counted; while `$1` is absent its sandbox never starts (exit 1, no command run).
  const launch = (flag) => {
    const args = ["-c", 'echo x >> "$2"; [ -e "$1" ] || { : > "$1"; exit 1; }; shift 2; exec "$@"', "srt", flag, join(dir, `${flag.split("/").pop()}.count`), "echo", "ran"];
    Object.defineProperty(args, SANDBOX_START, { value: { dir: join(dir, "starts"), at: 5, mounts: () => [{ path: "/h/.claude.json", role: "a masked credential path" }] } });
    return args;
  };
  const count = (flag) => readFileSync(join(dir, `${flag.split("/").pop()}.count`), "utf8").split("\n").filter(Boolean).length;
  const once = join(dir, "once");
  const r = await exec("sh", launch(once));
  assert.deepEqual([r.code, r.stdout.trim(), r.started, count(once)], [0, "ran", true, 2], "relaunched once, the second launch's result");
  const stream = join(dir, "stream");
  const s = await exec("sh", launch(stream), { input: Readable.from(["data"]) });
  assert.deepEqual([s.code, s.started, s.mounts.length, count(stream)], [1, false, 1, 1], "not relaunched: its failure stands, with the mounts");
});

test("before commands start side by side, every absent path their sandboxes write-protect in the tree is made, and none there is changed (#1133)", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { runValidation } = await import("../scripts/lib/checkout.mjs");
  const { SRT_PROTECTED, gitGuards, harnessConfigPaths } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "protect-"));
  const tree = join(root, "tree");
  execFileSync("git", ["init", "-q", tree]);
  rmSync(join(tree, ".git", "hooks"), { recursive: true, force: true });
  writeFileSync(join(tree, ".bashrc"), "keep\n");
  // srt that runs its command as it is: what each sandbox would bind is then on the host to look at.
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "srt"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
  const env = { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: process.env.HOME, TMPDIR: root, PENDULUM_LOCAL_SRT: join(root, "srt.json"), PENDULUM_LOCAL_SRT_GIT: join(root, "srt-git.json") };
  const v = await runValidation(tree, ["true", "true"], { env, timeoutMs: 60_000, quiet: true });
  assert.equal(v.green, true);
  const absent = [...gitGuards(tree), ...harnessConfigPaths(tree), ...[...SRT_PROTECTED.dirs, ...SRT_PROTECTED.files].map((p) => join(tree, p))].filter((p) => !existsSync(p));
  assert.deepEqual(absent, []);
  assert.equal(readFileSync(join(tree, ".bashrc"), "utf8"), "keep\n");
  rmSync(root, { recursive: true, force: true });
});

test("making the protected paths follows no link a sandboxed command planted in the tree (#1133)", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { protectTrees } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "planted-"));
  const tree = join(root, "tree");
  execFileSync("git", ["init", "-q", tree]);
  // Another repository's .git/config, which the command's sandbox may not write, behind the tree's exclude; a folder of
  // another tree behind its .github.
  writeFileSync(join(root, "config"), "[core]\n");
  mkdirSync(join(root, "elsewhere"));
  rmSync(join(tree, ".git", "info", "exclude"), { force: true });
  symlinkSync(join(root, "config"), join(tree, ".git", "info", "exclude"));
  symlinkSync(join(root, "elsewhere"), join(tree, ".github"));
  await protectTrees([tree], (inner) => exec(inner[0], inner.slice(1)));
  assert.equal(readFileSync(join(root, "config"), "utf8"), "[core]\n");
  assert.deepEqual(readdirSync(join(root, "elsewhere")), []);
  assert.equal(readFileSync(join(tree, ".bashrc"), "utf8"), "", "the rest is made all the same");
  rmSync(root, { recursive: true, force: true });
});

test("the read-only restore treats only an unborn HEAD as nothing to restore; a sandbox that failed to run throws (#869)", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { restoreToHead } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "unborn-"));
  execFileSync("git", ["init", "-q", root]);
  assert.deepEqual(await restoreToHead(root, (inner, o = {}) => exec(inner[0], inner.slice(1), o)), { restored: [], unstaged: [] });
  // srt that could not start: exit 1 with its own words, before git ran.
  const broken = () => exec("sh", ["-c", "echo 'Failed to create bridge sockets' >&2; exit 1"]);
  await assert.rejects(restoreToHead(root, broken), /rev-parse could not put the read-only paths back/);
  rmSync(root, { recursive: true, force: true });
});

test("a stage's start removes the git locks an interrupted run left, and leaves one a live process holds", { skip: !existsSync("/proc/self/fd") && "needs /proc" }, async () => {
  const { mkdtempSync, writeFileSync, rmSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync, spawn } = await import("node:child_process");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { prepareClone, staleGitLocks } = await import("../scripts/lib/local.mjs");
  const root = mkdtempSync(join(tmpdir(), "locks-"));
  const clone = join(root, "repo");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...a) => execFileSync("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  execFileSync("git", ["init", "-q", "-b", "main", clone]);
  writeFileSync(join(clone, "app.txt"), "v1\n");
  git("add", ".");
  git("commit", "-q", "-m", "i");
  const run = (inner) => exec(inner[0], inner.slice(1));
  const plant = () => {
    for (const l of ["config.lock", "refs/heads/main.lock"]) writeFileSync(join(clone, ".git", l), "");
  };
  const start = async () => (await prepareClone(clone, [], run, { fresh: true, locks: staleGitLocks(clone).stale })).locks.sort();
  plant();
  assert.throws(() => git("config", "pendulum.x", "1"), "the planted lock stops git");
  // A live holder: a process with the lock open. Both locks stay (the holder may be mid-way through a ref update too).
  const holder = spawn(process.execPath, ["-e", "require('fs').openSync(process.argv[1], 'r'); process.stdout.write('ok'); setInterval(() => {}, 1e3)", join(clone, ".git", "config.lock")], { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((ok) => holder.stdout.once("data", ok));
    assert.deepEqual(await start(), []);
    assert.deepEqual(staleGitLocks(clone).live.sort(), [".git/config.lock", ".git/refs/heads/main.lock"]);
  } finally {
    holder.kill();
    await new Promise((ok) => holder.once("exit", ok));
  }
  // The holder is gone: the next start removes both, and git works again.
  assert.deepEqual(await start(), [".git/config.lock", ".git/refs/heads/main.lock"]);
  git("config", "pendulum.x", "1");
  git("commit", "-q", "--allow-empty", "-m", "after");
  // A lock older than the box's last boot has no holder, whatever /proc says.
  plant();
  for (const l of ["config.lock", "refs/heads/main.lock"]) utimesSync(join(clone, ".git", l), new Date(0), new Date(0));
  assert.deepEqual(staleGitLocks(clone, { proc: join(root, "no-proc") }).stale.sort(), [".git/config.lock", ".git/refs/heads/main.lock"]);
  assert.deepEqual(staleGitLocks(join(root, "absent")), { stale: [], live: [] });
  rmSync(root, { recursive: true, force: true });
});

// #418: any label text is a Claude model id now, so the pinned agent file holds it as one quoted scalar.
test("pinModel writes a label's model id into an agent file as one YAML scalar, whatever its text", async () => {
  const { agentDefinition, pinModel } = await import("../scripts/lib/checkout.mjs");
  const text = "---\nname: implementer\ndescription: \"Does one item.\"\ntools: Read\nmodel: claude-sonnet-5-5\n---\n\nDo the item.\n";
  for (const model of ["a #x", "{a: b}", "claude-sonnet-5-5[1m]", "x\": y"]) {
    for (const harness of ["claude", "copilot"]) assert.equal(agentDefinition(pinModel(text, harness, model), "x").definition.model, model, `${harness}: ${model}`);
  }
});

test("#928, #1206 conflictHandover: a conflict of Pendulum's merge in a protected path, or one the agent's sandbox cannot write, is a person's; any other is the conflict pass's", async () => {
  const { conflictHandover } = await import("../scripts/lib/local.mjs");
  const protectedList = [".github/", "CODEOWNERS", ".agents/skills/", ".claude/", ".codex/"];
  assert.deepEqual(conflictHandover(["src/app.js", ".agents/skills/review/SKILL.md", ".github/workflows/ci.yml"], { protectedList }), [".agents/skills/review/SKILL.md", ".github/workflows/ci.yml"]);
  assert.deepEqual(conflictHandover(["src/app.js"], { protectedList }), []);
});

test("#909: every pnpm is pointed at the agent's store and metadata, by the names pnpm before 12 reads (npm_config_*) and pnpm 12's (pnpm_config_*)", async () => {
  const { storeEnv } = await import("../scripts/lib/agent.mjs");
  const env = storeEnv("/a");
  assert.deepEqual([env.npm_config_store_dir, env.pnpm_config_store_dir, env.npm_config_cache_dir, env.pnpm_config_cache_dir], ["/a/.store/pnpm", "/a/.store/pnpm", "/a/.store/pnpm-cache", "/a/.store/pnpm-cache"]);
});

test("#1227: on the local route serve takes an unlabelled Objective without --all though GitHub lists pendulum.yml active, and the Action takes none", () => {
  // GitHub lists a workflow with no event trigger as active all the same.
  const listed = { total_count: 1, workflows: [{ path: ".github/workflows/pendulum.yml", state: "active" }] };
  const issue = { number: 7, labels: [{ name: "pendulum:objective" }] };
  const serveTakes = (route) => adoptableBy(issue, { adopt: actionStateOf(listed, { route }) === "none", named: null, state: "Queued" });
  assert.deepEqual([serveTakes("local"), BACKENDS.actions.trigger.routes(issue, { PENDULUM_ROUTE: "local" })], [true, false]);
  assert.deepEqual([serveTakes(""), BACKENDS.actions.trigger.routes(issue, {})], [false, true]);
  // Past Queued too (In review, a Question, Blocked): the loop routes every Objective on the local route, so none is stranded.
  const inReview = { number: 8, labels: [{ name: "pendulum:objective" }, { name: "pendulum:in-review" }] };
  assert.deepEqual([BACKENDS.local.trigger.routes(inReview, { PENDULUM_ROUTE: "local" }), BACKENDS.local.trigger.routes(inReview, {})], [true, false]);
  // Serve's own env follows the workflow's route, a hot switch included; a shell value never stands.
  const env = { PENDULUM_ROUTE: "local" };
  takeRoute({}, env);
  assert.equal(env.PENDULUM_ROUTE, undefined);
  takeRoute({ PENDULUM_ROUTE: "local" }, env);
  assert.equal(env.PENDULUM_ROUTE, "local");
});

test("#1376: Pendulum's commands profile denies the clone's whole .git (its git profile names no clone)", async () => {
  const { srtSettings } = await import("../scripts/lib/local.mjs");
  const { join } = await import("node:path");
  assert.equal(new Set(srtSettings({ clone: "/c", home: "/h" }).filesystem.denyWrite).has(join("/c", ".git")), true);
});

test("#1376: a local command without srt's settings fails closed; only a --here delivery's process takes it as it is", async () => {
  const { runHere } = await import("../scripts/lib/backend.mjs");
  assert.throws(() => BACKENDS.local.sandbox.command(["true"], { PENDULUM_LOCAL: "1" }));
  runHere();
  try {
    assert.deepEqual(BACKENDS.local.sandbox.command(["true"], { PENDULUM_LOCAL: "1" }), ["true", []]);
  } finally {
    runHere(false);
  }
});

test("#1601: on a runner Pendulum's git in the agent's checkout gets its variables in its own command, and one left to the environment is an error", async () => {
  const { spawnSync } = await import("node:child_process");
  const { setAgent, sudoEnv } = await import("../scripts/lib/proc.mjs");
  const { agentGitCommand } = await import("../scripts/lib/lfs.mjs");
  setAgent({ user: "pendulum-agent", home: "/a", tmp: "/a/tmp", allow: new Set(), launcher: "namespace" });
  try {
    const env = { PATH: process.env.PATH };
    const [, args] = BACKENDS.actions.sandbox.git(agentGitCommand(["sh", "-c", 'echo "$GIT_NO_REPLACE_OBJECTS $GIT_TERMINAL_PROMPT"']), env);
    assert.equal(spawnSync("env", args.slice(args.lastIndexOf("env") + 1), { env: { ...sudoEnv(args, env), PATH: env.PATH }, encoding: "utf8" }).stdout, "1 0\n");
    assert.throws(() => BACKENDS.actions.sandbox.git(["git", "status"], { ...env, GIT_NO_REPLACE_OBJECTS: "1" }), (e) => (assert.deepEqual(e.dropped, ["GIT_NO_REPLACE_OBJECTS"]), true));
  } finally {
    setAgent(null);
  }
});
