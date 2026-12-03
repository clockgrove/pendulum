// The sandbox probe (#805): each gap the repository's own commands met in the local worker's sandbox maps to the setting
// that fixes it, and serve holds NEW starts until a probe of the current inputs passed. Plain values only.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CI_FIX, gapFixes, missingWorkerSecrets, probeHold, probeInputs, probeRows, violationGaps } from "../scripts/lib/probe.mjs";

test("probe: srt's violation lines give the refused hosts and the refused sockets or process starts, each once", () => {
  const lines = [
    "deny network-outbound cdn.playwright.dev:443 (host is not on the allow list)",
    "deny network-outbound cdn.playwright.dev:443 (host is not on the allow list)",
    "deny network-outbound Playwright.Download.Prss.Microsoft.com:443 (host is not on the allow list)",
    "deny network-outbound [::1]:9222 (host is not on the allow list)",
    "deny network-outbound /var/run/docker.sock",
    "deny process-exec /usr/bin/chromium",
    "deny file-write-create /home/u/.npmrc",
  ];
  const g = violationGaps(lines);
  assert.deepEqual(g.hosts, ["::1", "cdn.playwright.dev", "playwright.download.prss.microsoft.com"]);
  assert.deepEqual(g.sockets, ["deny network-outbound /var/run/docker.sock", "deny process-exec /usr/bin/chromium"]);
});

test("probe: each gap maps to the setting that fixes it, on each route", () => {
  const commands = [
    { step: "install", command: "pnpm install", ok: false, code: 1, refused: true, tail: "ECONNREFUSED" },
    { step: "validation", command: "pnpm test", ok: false, code: 2, refused: false, tail: "1 failed" },
    { step: "validation", command: "pnpm check", ok: true, code: 0 },
  ];
  const rows = gapFixes({ hosts: ["cdn.playwright.dev", "127.0.0.1"], sockets: ["deny process-exec /usr/bin/chromium"], secrets: ["NPM_TOKEN", "OTHER"], commands }, { route: "local", spec: "NPM_TOKEN=MY_NPM" });
  const by = (kind) => rows.filter((r) => r.kind === kind);
  assert.match(by("host")[0].fix, /^add `cdn\.playwright\.dev` to PENDULUM_LOCAL_DOMAINS/);
  assert.match(by("host")[1].fix, /PENDULUM_CI_CHECKS/, "an address no entry can allow belongs in CI");
  assert.equal(by("socket")[0].fix, CI_FIX);
  assert.match(by("secret")[0].fix, /`NPM_TOKEN=MY_NPM`: export MY_NPM/);
  assert.match(by("secret")[1].fix, /add `OTHER=SOURCE` to PENDULUM_WORKER_SECRETS/);
  // The install's failure is its refusal's; the test's own failure is named with its command and tail.
  assert.deepEqual(by("command").map((r) => r.subject), ["validation: pnpm test"]);
  assert.match(by("command")[0].fix, /^pnpm test exited 2; its output ends:\n1 failed$/);
  const runner = gapFixes({ hosts: ["cdn.playwright.dev"] }, { route: "runner" });
  assert.match(runner[0].fix, /allowed_domains/);
  // Nothing refused: a failed command is named even where it met no refusal of its own.
  assert.equal(gapFixes({ commands: [{ ...commands[0], refused: false }] }).length, 1);
  assert.deepEqual(gapFixes({ commands: [commands[2]] }), []);
});

test("probe: a declared worker secret is missing when its SOURCE has no one-line value in serve's shell", () => {
  assert.deepEqual(missingWorkerSecrets("A=SRC_A, B=SRC_B, C", { SRC_A: "v", SRC_B: "  ", C: "x\ny" }), ["B", "C"]);
  assert.deepEqual(missingWorkerSecrets("", {}), []);
});

test("probe: its inputs' key changes with a lockfile, an install or validation setting or the hosts, and with nothing else", () => {
  const base = { lockfiles: { "pnpm-lock.yaml": "abc" }, settings: { PENDULUM_INSTALL: "auto", PENDULUM_VALIDATION: "pnpm test", PENDULUM_HARNESS: "claude" }, hosts: ["github.com"] };
  const k = probeInputs(base).key;
  assert.equal(probeInputs({ ...base, settings: { ...base.settings, PENDULUM_HARNESS: "codex" } }).key, k, "a setting the probe does not run with");
  assert.equal(probeInputs({ ...base, hosts: ["github.com", "github.com"] }).key, k);
  assert.notEqual(probeInputs({ ...base, lockfiles: { "pnpm-lock.yaml": "abd" } }).key, k);
  assert.notEqual(probeInputs({ ...base, settings: { ...base.settings, PENDULUM_VALIDATION: "pnpm check" } }).key, k);
  assert.notEqual(probeInputs({ ...base, settings: { ...base.settings, PENDULUM_INSTALL: "npm ci" } }).key, k);
  assert.notEqual(probeInputs({ ...base, hosts: ["github.com", "cdn.playwright.dev"] }).key, k);
});

test("serve: new starts go on only after a probe of the current inputs passed; changed inputs rerun it and hold", () => {
  // Unchanged and passed: start.
  assert.deepEqual(probeHold({ recorded: { key: "k1", passed: true }, current: "k1" }), { start: true, rerun: false, line: null });
  // Unchanged and failed: hold, no rerun until the inputs change.
  const failed = probeHold({ recorded: { key: "k1", passed: false, gaps: 2 }, current: "k1" });
  assert.deepEqual([failed.start, failed.rerun], [false, false]);
  assert.match(failed.line, /found gaps \(2\).*no new Objective starts/);
  // Changed (whatever the last result): rerun and hold; while it runs, hold without a second run.
  for (const passed of [true, false]) {
    const changed = probeHold({ recorded: { key: "k1", passed }, current: "k2" });
    assert.deepEqual([changed.start, changed.rerun], [false, true]);
    assert.match(changed.line, /changed.*running ones go on/);
  }
  assert.deepEqual(probeHold({ recorded: { key: "k1", passed: true }, current: "k2", running: true }).rerun, false);
  // No probe yet for this clone: rerun and hold.
  const none = probeHold({ recorded: null, current: "k1" });
  assert.deepEqual([none.start, none.rerun], [false, true]);
  assert.match(none.line, /none has run/);
});

test("probe: doctor's rows are one per command, then one FAIL per gap", () => {
  const rows = probeRows({ commands: [{ step: "install", command: "pnpm i", ok: true }, { step: "validation", command: "pnpm t", ok: false, code: 1 }], rows: [{ kind: "host", subject: "a.example", fix: "add it" }] });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["probe: install", "PASS"], ["probe: validation", "FAIL"], ["probe gap: host", "FAIL"]]);
});
