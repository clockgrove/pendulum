// setup's app step (#471): a GitHub App from a pre-filled definition, by GitHub's App Manifest flow. The listener is
// Pendulum's own and runs in this process with the flow's real function; GitHub's side is given as plain values: the
// App record its code exchange returns, and the secrets and lists its pre-flight reads.
import "./temp.mjs";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { APP_OPTIONAL_PERMISSIONS, APP_PERMISSIONS, permissionGaps } from "../scripts/lib/app-token.mjs";
import { appManifest, appMismatch, appsSettingsUrl, browserCommands, createAppFromManifest, isWsl, manifestPermissions, preflightProblems, scrub, secretSetCommand, webOrigin } from "../scripts/lib/app-manifest.mjs";
import { SETUP_STEPS, probeAfter, setupSteps } from "../scripts/setup.mjs";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
const PEM_LINES = PEM.split("\n").filter((l) => l.length >= 16 && !l.startsWith("-----"));
const WEBHOOK_SECRET = "whsec-0123456789abcdef";
const CLIENT_SECRET = "clientsecret-0123456789abcdef";
const SHARED_ORG = { ...APP_PERMISSIONS, ...APP_OPTIONAL_PERMISSIONS, organization_projects: "write" };
const SHARED_USER = { ...APP_PERMISSIONS, ...APP_OPTIONAL_PERMISSIONS };
const REPO = { owner: "acme", name: "widgets", full: "acme/widgets" };
const WEB = "https://github.com";

const repoRecord = (type, { admin = true } = {}) => ({
  id: 4242,
  name: "widgets",
  full_name: "acme/widgets",
  html_url: "https://github.com/acme/widgets",
  default_branch: "main",
  owner: { login: "acme", id: 77, type },
  permissions: { admin, push: true, pull: true },
});

/** The App record GitHub's code exchange returns for `manifest`, with `addPermissions` over what it asked for. */
const appRecord = (manifest, addPermissions = {}) => ({
  id: 123456,
  slug: "pendulum-widgets",
  name: manifest.name,
  html_url: "https://github.com/apps/pendulum-widgets",
  owner: { login: "acme", id: 77, type: "Organization" },
  permissions: { ...manifest.default_permissions, ...addPermissions },
  events: manifest.default_events,
  client_id: "Iv1.abc",
  client_secret: CLIENT_SECRET,
  webhook_secret: WEBHOOK_SECRET,
  pem: PEM,
});

const leaks = (text) => [PEM, ...PEM_LINES, WEBHOOK_SECRET, CLIENT_SECRET].filter((s) => text.includes(s));
const unescape = (s) => s.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));

/** The browser's load of the start page: the form it posts to GitHub. */
async function loadStart(start) {
  const res = await fetch(start);
  const page = await res.text();
  const action = unescape(/<form method="post" action="([^"]+)"/.exec(page)[1]);
  const manifest = JSON.parse(unescape(/name="manifest" value="([^"]+)"/.exec(page)[1]));
  return { res, page, action, manifest, state: new URL(action).searchParams.get("state") };
}

/**
 * The flow in this process: GitHub's exchange answers with the App record for each code (`exchanged` lists them), and
 * `save` records what it is given unless `opts` brings its own; its opened addresses and lines are kept.
 */
async function inProcess(opts = {}) {
  const lines = [];
  const exchanged = [];
  const saved = [];
  let onOpen;
  const firstOpen = new Promise((r) => (onOpen = r));
  const stop = new AbortController();
  let asked = null;
  const flow = createAppFromManifest(REPO, repoRecord("Organization"), {
    web: WEB,
    input: null,
    signal: stop.signal,
    say: (l) => lines.push(l),
    open: onOpen,
    exchange: async (code) => (exchanged.push(code), appRecord(asked)),
    save: async (repo, values) => (saved.push(values), Object.keys(values)),
    ...opts,
  });
  flow.catch(() => {});
  const start = await firstOpen;
  const loaded = await loadStart(start);
  asked = loaded.manifest;
  // GitHub's redirect back to the listener, with the code it made and the state it was given.
  const callback = (code, state = loaded.state) => `${loaded.manifest.redirect_url}?code=${code}${state === null ? "" : `&state=${state}`}`;
  // Each test's end stops its flow, passed or failed, so no listener outlives it.
  return { flow, start, ...loaded, callback, lines, exchanged, saved, restore: () => stop.abort() };
}

test("the App's manifest asks for exactly the shared permission list, never workflows, with its webhook off; app runs only when named", () => {
  assert.deepEqual(manifestPermissions(), SHARED_ORG);
  assert.deepEqual(manifestPermissions({ userAccount: true }), SHARED_USER);
  for (const [perms, userAccount] of [[manifestPermissions(), false], [manifestPermissions({ userAccount: true }), true]]) {
    assert.deepEqual(permissionGaps(perms, { userAccount }), { missing: [], extra: [] });
    assert.equal(perms.workflows, undefined);
  }
  const m = appManifest(repoRecord("Organization"), "http://127.0.0.1:1/callback");
  assert.equal(m.name, "Pendulum (widgets)");
  assert.deepEqual(m.hook_attributes, { url: "https://github.com/acme/widgets", active: false });
  assert.deepEqual(m.default_events, []);
  assert.equal(m.public, false);
  assert.ok(appManifest({ ...repoRecord("User"), name: "a-repository-name-far-too-long-for-it" }, "x").name.length <= 34);
  // `all` never makes a new App; named, it runs first.
  assert.deepEqual(setupSteps(["--apply", "all"]), SETUP_STEPS);
  assert.deepEqual(setupSteps(["--apply", "labels,app"]), ["app", "labels"]);
  assert.deepEqual(setupSteps(["--apply", "app", "--apply", "all"]), ["app", ...SETUP_STEPS]);
});

test("the web origin follows the API, $BROWSER takes %s and arguments, and output holding any part of a secret is not shown", () => {
  assert.equal(webOrigin("https://api.github.com"), "https://github.com");
  assert.equal(webOrigin("https://api.github.com/"), "https://github.com");
  // GitHub Enterprise Server and any other address are refused.
  for (const api of ["https://ghe.example.com/api/v3", "https://proxy.example.com", "http://127.0.0.1:9/api/v3"]) assert.throws(() => webOrigin(api), /the app step works with github\.com only/);
  const url = "http://127.0.0.1:9/abc";
  assert.deepEqual(browserCommands("firefox", url), [["firefox", [url]]]);
  assert.deepEqual(browserCommands("firefox --new-window %s:chromium", url), [["firefox", ["--new-window", url]], ["chromium", [url]]]);
  assert.deepEqual(browserCommands("wslview --x", url), [["wslview", ["--x", url]]]);
  // A key's short last line is never left behind: the whole output goes once any line of it is there.
  const shortTail = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAxyz0123456789\nAb==\n-----END RSA PRIVATE KEY-----\n";
  assert.equal(scrub(`failed to set: ${shortTail}`, ["123456", shortTail]), "(its output held a secret value, so it is not shown)");
  assert.equal(scrub("HTTP 403: Resource not accessible", ["123456", shortTail]), "HTTP 403: Resource not accessible");
});

test("setup --apply app: GitHub's redirect becomes the two secrets through gh's stdin; a wrong state is refused; the key is never shown or stored", { timeout: 60_000 }, async () => {
  const p = await inProcess();
  try {
    assert.match(p.start, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    assert.equal(p.action, `${WEB}/organizations/acme/settings/apps/new?state=${p.state}`);
    assert.match(p.state, /^[0-9a-f]{48}$/);
    assert.deepEqual(p.manifest.default_permissions, SHARED_ORG, "the served manifest asks for the shared list");
    assert.equal(p.manifest.hook_attributes.active, false);
    assert.equal(new URL(p.manifest.redirect_url).origin, new URL(p.start).origin);
    // Another page's redirects, with a code of their own: refused before GitHub is asked anything, one line said.
    assert.equal((await fetch(p.callback("attackercode123", "0".repeat(48)), { redirect: "manual" })).status, 400);
    assert.equal((await fetch(p.callback("attackercode123", null), { redirect: "manual" })).status, 400);
    assert.deepEqual(p.exchanged, [], "no code of a refused redirect is exchanged");
    assert.equal(p.lines.filter((l) => /refused a redirect/.test(l)).length, 1, "refusals close together are one line");
    const back = await fetch(p.callback("code1abcdefghij"), { redirect: "manual" });
    assert.equal(back.status, 302);
    assert.equal(back.headers.get("location"), `${WEB}/apps/pendulum-widgets/installations/new`);
    assert.deepEqual(leaks(await back.text()), []);
    assert.deepEqual(await p.flow, { appId: 123456, slug: "pendulum-widgets", installUrl: `${WEB}/apps/pendulum-widgets/installations/new`, saved: ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"] });
    assert.deepEqual(p.exchanged, ["code1abcdefghij"]);
    assert.deepEqual(p.saved, [{ PENDULUM_APP_ID: "123456", PENDULUM_APP_PRIVATE_KEY: PEM }], "the id and the whole key, nothing else");
    assert.deepEqual(leaks(p.lines.join("\n")), [], "no secret in the flow's lines");
    assert.ok(!p.lines.join("\n").includes("code1abcdefghij"), "nor the code");
  } finally {
    p.restore();
  }
  // Each secret reaches gh on its stdin, whole, never in its arguments.
  assert.deepEqual(secretSetCommand(REPO, "PENDULUM_APP_PRIVATE_KEY", PEM), { args: ["secret", "set", "PENDULUM_APP_PRIVATE_KEY", "--repo", "acme/widgets"], input: PEM });
  assert.deepEqual(secretSetCommand(REPO, "PENDULUM_APP_ID", 123456, { org: true }), { args: ["secret", "set", "PENDULUM_APP_ID", "--org", "acme", "--repos", "widgets"], input: "123456" });
});

test("setup --apply app refuses an App GitHub made with a permission beyond the shared list: nothing is saved, and its settings page is named", () => {
  const manifest = appManifest(repoRecord("Organization"), "http://127.0.0.1:1/callback");
  assert.deepEqual(appMismatch(appRecord(manifest), manifest, "acme"), []);
  assert.deepEqual(appMismatch(appRecord(manifest, { workflows: "write" }), manifest, "acme"), ["it has workflows:write beyond Pendulum's permissions"]);
  assert.equal(appsSettingsUrl(WEB, repoRecord("Organization"), "pendulum-widgets"), `${WEB}/organizations/acme/settings/apps/pendulum-widgets`);
  // An App with no valid slug: the list, never a page built from it.
  assert.equal(appsSettingsUrl(WEB, repoRecord("Organization"), "../x y"), `${WEB}/organizations/acme/settings/apps`);
});

test("setup --apply app checks before the browser opens: no secret overwritten without --replace, no organization secret taken from other repositories", () => {
  const given = { repo: REPO, repoData: repoRecord("Organization"), auth: { code: 0 }, inRepo: { value: [] } };
  assert.deepEqual(preflightProblems(given), []);
  assert.match(preflightProblems({ ...given, inRepo: { value: ["PENDULUM_APP_PRIVATE_KEY"] } }).join("\n"), /already has PENDULUM_APP_PRIVATE_KEY: pass --replace/);
  const shared = { secret: { value: { visibility: "selected" } }, repos: { value: { total_count: 2, repositories: [{ full_name: "acme/widgets" }, { full_name: "acme/gears" }] } } };
  const org = preflightProblems({ ...given, org: true, replace: true, orgList: { value: {} }, orgSecrets: { PENDULUM_APP_ID: { secret: { value: null } }, PENDULUM_APP_PRIVATE_KEY: shared } });
  assert.deepEqual(org, ["acme's PENDULUM_APP_PRIVATE_KEY also serves acme/gears: saving it for widgets alone would take it from them; use --secret-scope repo"]);
});

/** A raw GET or other method to the listener with the Host header given. */
const raw = (url, { method = "GET", host } = {}) =>
  new Promise((ok, fail) => {
    const u = new URL(url);
    const req = request({ host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers: host ? { host } : {} }, (res) => {
      res.resume();
      res.on("end", () => ok(res.statusCode));
    });
    req.on("error", fail);
    req.end();
  });

test("the listener: only GET with its own Host, the start page's headers, and one redirect at a time", { timeout: 60_000 }, async () => {
  let release;
  const slow = new Promise((r) => (release = r));
  let saving;
  const saveStarted = new Promise((r) => (saving = r));
  const p = await inProcess({
    save: async () => {
      saving();
      await slow;
      return ["PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"];
    },
  });
  try {
    const { res, manifest, state } = p;
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'; script-src 'sha256-[^']+'; base-uri 'none'; frame-ancestors 'none'/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.equal(await raw(p.start, { method: "POST" }), 400, "no POST");
    assert.equal(await raw(p.start, { host: "rebound.example.com" }), 400, "no other Host");
    assert.equal(await raw(`${manifest.redirect_url}?state=${state}&code=x`, { host: "evil.test:80" }), 400);
    const callback = p.callback("code1abcdefghij");
    const first = fetch(callback, { redirect: "manual" });
    await Promise.race([saveStarted, p.flow.then(() => assert.fail("the flow ended before its save"))]);
    // While the first redirect is being saved: the same redirect again is turned away.
    assert.equal((await fetch(callback, { redirect: "manual" })).status, 409);
    release();
    assert.equal((await first).status, 302);
    const result = await p.flow;
    assert.equal(result.slug, "pendulum-widgets");
  } finally {
    release();
    p.restore();
  }
});


test("setup ends with the sandbox probe on a first setup (whole, or the step writing a new workflow), never on a re-render", () => {
  assert.equal(probeAfter([]), true);
  assert.equal(probeAfter(["--yes", "--apply", "all"]), true);
  assert.equal(probeAfter(["--yes", "--apply", "workflow", "--action", "clockgrove/pendulum@v0.10.40"]), false);
  assert.equal(probeAfter(["--apply", "labels,protection"]), false);
  // The setup skill's first setup, one step at a time: the workflow step that writes a new file probes.
  assert.equal(probeAfter(["--yes", "--apply", "workflow"], { firstWorkflow: true }), true);
});

test("WSL is told by its interop variable or binfmt_misc entry, not /proc/version's text (#967)", () => {
  assert.equal(isWsl({ WSL_INTEROP: "/run/WSL/1_interop" }, () => false), true);
  assert.equal(isWsl({}, (p) => p === "/proc/sys/fs/binfmt_misc/WSLInterop-late"), true);
  assert.equal(isWsl({}, () => false), false);
});
