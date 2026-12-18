// The sandbox probe (#805): each gap the repository's own commands met in the local worker's sandbox maps to the setting
// that fixes it, and serve holds NEW starts until a probe of the current inputs passed. Plain values only.
import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { CI_FIX, gapFixes, holdsStarts, missingWorkerSecrets, probeFile, probeHold, probeInputs, probeRows, readProbe, secretPresence, staleProbeDirs, violationGaps, writeProbe } from "../scripts/lib/probe.mjs";
import { dropHeldSecrets, holdSecrets } from "../scripts/lib/inputs.mjs";
import { Local, leaseEnd } from "../scripts/local.mjs";

test("probe: srt's refusals give the refused hosts by their fields and the refused sockets or process starts, each once", () => {
  const violations = [
    // The hosts srt's proxy asked about and was refused (lib/probe-srt.mjs), whatever srt's own line for them says.
    { host: "cdn.playwright.dev", port: 443 },
    { host: "cdn.playwright.dev", port: 443 },
    { host: "Playwright.Download.Prss.Microsoft.com", port: 443 },
    { host: "[::1]", port: 9222 },
    { line: "deny network-outbound cdn.playwright.dev:443 (refused: reworded by srt)" },
    { line: "deny network-outbound /var/run/docker.sock" },
    { line: "deny process-exec /usr/bin/chromium" },
    { line: "deny file-write-create /home/u/.npmrc" },
  ];
  const g = violationGaps(violations);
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
  // The gateway, which the worker reaches through Pendulum's relay alone, is no host gap while the relay is open.
  assert.deepEqual(gapFixes({ hosts: ["ai-gateway.vercel.sh"] }, { relayed: ["ai-gateway.vercel.sh"] }), []);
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

test("#908 serve: only a gap a probe of the current inputs found holds new starts; while a probe of changed inputs runs, starts go on", () => {
  // Unchanged, no sandbox gap (passed, or only commands that failed on their own): start.
  assert.deepEqual(probeHold({ recorded: { key: "k1", hold: false }, current: "k1" }), { start: true, rerun: false, line: null });
  // Unchanged with a sandbox gap: hold, no rerun until the inputs change.
  const held = probeHold({ recorded: { key: "k1", hold: true, gaps: 2 }, current: "k1" });
  assert.deepEqual([held.start, held.rerun], [false, false]);
  // Changed (whatever the last result), or none ran yet: rerun, and starts go on meanwhile; no second run while it runs.
  for (const recorded of [{ key: "k1", hold: true }, { key: "k1", hold: false }, null]) {
    const changed = probeHold({ recorded, current: "k2" });
    assert.deepEqual([changed.start, changed.rerun], [true, true]);
  }
  assert.deepEqual(Object.values(probeHold({ recorded: { key: "k1", hold: true }, current: "k2", running: true })).slice(0, 2), [true, false]);
});

test("probe: only a refused host or socket or a missing secret holds starts; a command that failed on its own never does", () => {
  assert.equal(holdsStarts(gapFixes({ commands: [{ step: "validation", command: "pnpm test", ok: false, code: 1 }] })), false);
  assert.equal(holdsStarts(gapFixes({ hosts: ["cdn.playwright.dev"] })), true);
  assert.equal(holdsStarts(gapFixes({ sockets: ["deny process-exec /usr/bin/chromium"] })), true);
  assert.equal(holdsStarts(gapFixes({ secrets: ["NPM_TOKEN"] })), true);
});

test("serve: probeGate holds on a sandbox gap, not on a failed command or a probe that could not run, and reruns when the key changes", async () => {
  const dev = mkdtempSync(join(tmpdir(), "probe-gate-"));
  execFileSync("git", ["init", "-q", dev]);
  let key = "k1";
  let next = null;
  let runs = 0;
  const loop = Object.assign(Object.create(Local.prototype), {
    dev,
    probeInputsNow: () => ({ key }),
    sandboxProbe: async () => {
      runs += 1;
      if (next instanceof Error) throw next;
      writeProbe(dev, { key, ...next });
      return { key, ...next };
    },
  });
  const settle = async () => {
    const line = loop.probeGate();
    await loop.probeRun;
    return line;
  };
  // No record yet: the probe runs and starts go on meanwhile (#908); a refused host then holds.
  next = { passed: false, hold: true, gaps: 1, rows: [{ kind: "host", subject: "cdn.playwright.dev", fix: "add it" }] };
  assert.equal(await settle(), null);
  assert.match(loop.probeGate(), /1 sandbox gap/);
  assert.equal(runs, 1, "the same inputs are not probed again");
  // The key changes (a lockfile): rerun; a plain command failure is reported, never held.
  key = "k2";
  next = { passed: false, hold: false, gaps: 1, rows: [{ kind: "command", subject: "validation: pnpm test", fix: "pnpm test exited 1" }] };
  assert.equal(await settle(), null);
  assert.equal(runs, 2);
  assert.equal(loop.probeGate(), null);
  // The probe itself could not run (its launcher): recorded with its error, nothing held.
  key = "k3";
  next = new Error("srt's library could not run the command");
  await settle();
  assert.equal(readProbe(dev).hold, false);
  assert.match(readProbe(dev).error, /srt's library/);
  assert.equal(loop.probeGate(), null);
  assert.equal(runs, 3);
});

test("#908 serve: a probe's gap stops the work stages started while it ran, pending or launched after it ended, never a review", async () => {
  const dev = mkdtempSync(join(tmpdir(), "probe-stop-"));
  execFileSync("git", ["init", "-q", dev]);
  let found;
  const gap = new Promise((r) => (found = r));
  const child = (issue, stage) => ({ issue, stage, killed: null, kill(sig) { this.killed = sig; } });
  const work = child(2, "work");
  const review = child(3, "review");
  const loop = Object.assign(Object.create(Local.prototype), { dev, children: new Set([work, review]), probeInputsNow: () => ({ key: "k1" }), sandboxProbe: () => gap });
  assert.equal(loop.probeGate(), null);
  const window = loop.probeWindow;
  // #1 is still taking its lease (no process yet), #2's work stage runs, #3 delivered and its review runs.
  for (const n of [1, 2, 3]) loop.probeStart(window, n);
  found({ key: "k1", passed: false, hold: true, gaps: 1, rows: [{ kind: "host", subject: "cdn.playwright.dev", fix: "add it" }] });
  await loop.probeRun;
  assert.equal(work.killed, "SIGTERM");
  assert.match(loop.probeStopOf(1, "work"), /1 sandbox gap/);
  assert.equal(review.killed, null);
  assert.equal(loop.probeStopOf(3, "review"), null);
  // A pick of the same tick launched after the probe ended: stopped before its stage starts.
  loop.probeStart(window, 4);
  assert.match(loop.probeStopOf(4, "work"), /1 sandbox gap/);
});

test("probe: doctor's rows are one per command, then one FAIL per gap", () => {
  const rows = probeRows({ commands: [{ step: "install", command: "pnpm i", ok: true }, { step: "validation", command: "pnpm t", ok: false, code: 1 }], rows: [{ kind: "host", subject: "a.example", fix: "add it" }] });
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [["probe: install", "PASS"], ["probe: validation", "FAIL"], ["probe gap: host", "FAIL"]]);
});

test("probe: a held secret in a command's output never reaches probe.json, doctor's rows or a fix", () => {
  const dev = mkdtempSync(join(tmpdir(), "probe-redact-"));
  execFileSync("git", ["init", "-q", dev]);
  const secret = "sk-probe-0123456789abcdef";
  holdSecrets([secret]);
  try {
    const commands = [{ step: "validation", command: "pnpm test", ok: false, code: 1, tail: `token ${secret} rejected` }];
    const rows = gapFixes({ commands });
    writeProbe(dev, { key: "k", hold: false, gaps: rows.length, rows, commands });
    const text = readFileSync(probeFile(dev), "utf8");
    assert.ok(!text.includes(secret));
    assert.match(text, /token \*\*\* rejected/);
    assert.ok(!JSON.stringify(probeRows({ commands, rows })).includes(secret));
  } finally {
    dropHeldSecrets();
  }
});

test("#821: probe.json in a worktree's clone is in its repository's info/exclude, once, so git add -A never takes it", () => {
  const root = mkdtempSync(join(tmpdir(), "probe-exclude-"));
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
  git("init", "-q", join(root, "main"));
  git("-C", join(root, "main"), "commit", "-q", "--allow-empty", "-m", "base");
  git("-C", join(root, "main"), "worktree", "add", "-q", join(root, "wt"));
  const dev = join(root, "wt");
  writeProbe(dev, { key: "a" });
  writeProbe(dev, { key: "b" });
  assert.equal(git("-C", dev, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(root, "main", ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l === "/.pendulum/").length, 1);
});

test("probe: a worker secret exported since the last probe changes its key (presence only, never the value)", () => {
  const spec = "NPM_TOKEN=MY_NPM";
  const before = probeInputs({ secrets: secretPresence(spec, {}) });
  const after = probeInputs({ secrets: secretPresence(spec, { MY_NPM: "v1" }) });
  assert.notEqual(before.key, after.key);
  assert.equal(probeInputs({ secrets: secretPresence(spec, { MY_NPM: "v2" }) }).key, after.key);
  assert.deepEqual(after.secrets, { NPM_TOKEN: true });
});

test("probe: a crashed run's folder goes; the current run's and another live run's stay", () => {
  const now = 10_000_000;
  const owners = { "probe-aaaaaa": { pid: 11, startedAt: now - 1000 }, "probe-bbbbbb": { pid: 22, startedAt: now - 1000 }, "probe-cccccc": { pid: 11, startedAt: now - 9_000_000 }, "probe-dddddd": null };
  const stale = staleProbeDirs("/x", {
    current: "probe-eeeeee",
    now,
    maxAgeMs: 5_000_000,
    alive: (pid) => pid === 11,
    list: () => [...Object.keys(owners), "probe-eeeeee", "1234"],
    read: (f) => {
      const o = owners[f.split("/")[2]];
      if (!o) throw new Error("none");
      return JSON.stringify(o);
    },
    mtime: () => now - 100,
  });
  assert.deepEqual(stale, ["probe-bbbbbb", "probe-cccccc"]);
});

test("#908 a machine with no budget setting runs one stage per CPU thread; its CPU and memory pressure hold starts, not its size", async () => {
  const { defaultStages } = await import("../scripts/lib/machine.mjs");
  // This machine when measured: 24 CPU threads and 45 GB; the earlier default gave 5.
  assert.equal(defaultStages({ cpus: 24, memBytes: 45 * 2 ** 30 }), 24);
});

test("#908 serve: a resumed work stage meets the sandbox gap a probe of the current inputs found, as a new start would", () => {
  const dev = mkdtempSync(join(tmpdir(), "probe-resume-"));
  execFileSync("git", ["init", "-q", dev]);
  writeProbe(dev, { key: "k1", passed: false, hold: true, gaps: 1, rows: [{ kind: "host", subject: "cdn.playwright.dev", fix: "add it" }] });
  const loop = Object.assign(Object.create(Local.prototype), { dev, probeInputsNow: () => ({ key: "k1" }), resuming: new Set([5]) });
  // A Block reason (any text) is the stop; null is none.
  assert.notEqual(loop.probeStopOf(5, "work"), null);
});

test("#908 serve: a probe's Block that could not be written keeps the lease (a lapse), so the stage is never dropped unBlocked", async () => {
  const loop = Object.assign(Object.create(Local.prototype), { probeStarts: new Map(), probeStopOf: () => "a gap", block: async () => Promise.reject(new Error("POST failed (502)")) });
  const ended = await loop.probeStopped(7, "work", { code: null, exit: null, usd: null });
  assert.equal(leaseEnd({ lost: false, stopping: false, failure: null, result: ended }), "lapse");
});

test("#1386: the probe reads a worker secret's SOURCE as the worker would get it, cut to machine.json's `secrets`, and names that list as the fix", async () => {
  const { onlyNames } = await import("../scripts/lib/machine.mjs");
  const spec = "NPM_TOKEN=MY_NPM";
  const shell = onlyNames({ MY_NPM: "npm-1", PATH: "/bin" }, []);
  assert.deepEqual([missingWorkerSecrets(spec, shell), secretPresence(spec, shell)], [["NPM_TOKEN"], { NPM_TOKEN: false }], "exported, but not listed: missing");
  assert.equal(gapFixes({ secrets: ["NPM_TOKEN"] }, { route: "local", spec, allowed: [] })[0].unlisted, "MY_NPM", "its fix names machine.json's `secrets`");
  assert.equal(gapFixes({ secrets: ["NPM_TOKEN"] }, { route: "local", spec, allowed: ["MY_NPM"] })[0].unlisted, undefined, "listed: only the export is owed");
});
