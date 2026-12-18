// The sandbox probe (#805, `pendulum doctor --probe`): the repository's own setup, install and validation commands, run
// once in the sandbox a local worker gets (Local.stageEnv's settings, checkout.mjs sh), and every gap they met there
// named with the setting that fixes it. Here: what the probe reads and decides, as plain values; the run itself is
// Local.sandboxProbe (scripts/local.mjs), and serve's hold on new starts is probeHold.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INSTALLS } from "./checkout.mjs";
import { isSandboxHost, pendulumDir } from "./local.mjs";
import { parseWorkerSecrets } from "./worker-secrets.mjs";
import { redactSecrets } from "./inputs.mjs";

/** The settings whose values are the probe's inputs, besides the lockfiles. */
export const PROBE_SETTINGS = ["PENDULUM_INSTALL", "PENDULUM_VALIDATION", "PENDULUM_LOCAL_VALIDATION", "PENDULUM_LOCAL_SETUP", "PENDULUM_LOCAL_DOMAINS", "PENDULUM_ALLOWED_DOMAINS", "PENDULUM_WORKER_SECRETS"];

/** Where serve and setup keep the probe's last result for a clone: beside the Objectives' directories. */
export const probeFile = (dev) => join(dev, ".pendulum", "probe.json");

/** CI is where a command the local sandbox cannot run belongs. */
export const CI_FIX = "belongs in CI under PENDULUM_CI_CHECKS (and out of PENDULUM_LOCAL_VALIDATION, which then lists the commands this machine's sandbox can run)";

/**
 * The probe's inputs, as plain values: the default branch's lockfiles (`lockfiles`: {name: git blob id}), the settings
 * the probe runs with (`settings`: PROBE_SETTINGS' values) and the hosts the sandbox allows (`hosts`). `key`: one hash
 * of all of it, which changes when any of them does.
 */
export function probeInputs({ lockfiles = {}, settings = {}, hosts = [], secrets = {} }) {
  const lock = Object.fromEntries(Object.keys(lockfiles).sort().map((k) => [k, String(lockfiles[k])]));
  const set = Object.fromEntries(PROBE_SETTINGS.map((k) => [k, String(settings[k] ?? "")]));
  const allowed = [...new Set(hosts.map(String))].sort();
  // Whether each declared worker secret has a value in serve's shell (never the value), so exporting one reruns the probe.
  const present = Object.fromEntries(Object.keys(secrets).sort().map((k) => [k, !!secrets[k]]));
  const key = createHash("sha256").update(JSON.stringify({ lock, set, allowed, present })).digest("hex").slice(0, 16);
  return { key, lockfiles: lock, settings: set, hosts: allowed, secrets: present };
}

/**
 * Each worker secret `spec` declares, by NAME: whether its SOURCE has a value in `env` (missingWorkerSecrets' answer). In
 * local mode `env` is serve's shell cut to machine.json's `secrets` (machine.mjs onlyNames), as the worker would get it.
 */
export function secretPresence(spec = "", env = {}) {
  const missing = new Set(missingWorkerSecrets(spec, env));
  return Object.fromEntries(parseWorkerSecrets(spec).entries.map((e) => [e.name, !missing.has(e.name)]));
}

/**
 * The lockfiles INSTALLS knows on `branch` of the clone `dev`, each as git's blob id (no file is read into Pendulum's
 * memory); a lockfile the branch lacks is left out.
 */
export function branchLockfiles(dev, branch, { git = (args) => spawnSync("git", ["-C", dev, ...args], { encoding: "utf8", timeout: 30_000 }) } = {}) {
  const out = {};
  for (const name of new Set(INSTALLS.map((i) => i.lockfile))) {
    const r = git(["rev-parse", "-q", "--verify", `${branch}:${name}`]);
    if (r.status === 0 && r.stdout.trim()) out[name] = r.stdout.trim();
  }
  return out;
}

/**
 * The hosts srt refused (lib/probe-srt.mjs: `{host, port}`, the fields srt's proxy asked about), and the sockets or
 * process starts its monitors recorded (`{line}`: `network-outbound /path`, `network-bind`, `process-exec`, the macOS
 * monitor's), each once. srt hands a monitor's violation over as its log text alone (SandboxViolationEvent `line`), so
 * that text is all there is to read; lines of any other kind (a file write) are no gap the probe maps.
 */
export function violationGaps(violations = []) {
  const hosts = new Set();
  const sockets = new Set();
  for (const v of violations) {
    if (typeof v?.host === "string" && v.host) hosts.add(v.host.replace(/^\[|\]$/g, "").toLowerCase());
    else if (typeof v?.line === "string" && /network-outbound \/|network-bind|process-exec|process-fork/.test(v.line)) sockets.add(v.line.trim().slice(0, 200));
  }
  return { hosts: [...hosts].sort(), sockets: [...sockets] };
}

/**
 * The worker secrets declared (`spec`, PENDULUM_WORKER_SECRETS) whose SOURCE has no value in the shell that runs serve
 * (`env`, cut to machine.json's `secrets` in local mode: machine.mjs onlyNames): names only.
 */
export function missingWorkerSecrets(spec = "", env = {}) {
  return parseWorkerSecrets(spec)
    .entries.filter((e) => !(typeof env[e.source] === "string" && env[e.source].trim() && !/[\r\n]/.test(env[e.source])))
    .map((e) => e.name);
}

/**
 * Each gap the probe found, with the setting that fixes it: `{kind, subject, fix}`. `route` "local" (this machine's
 * sandbox: PENDULUM_LOCAL_DOMAINS) or "runner" (the workflow's `allowed_domains`).
 *  - a refused host: the exact entry to add; a host no entry can allow (an address, a port, localhost) belongs in CI;
 *  - a refused socket or process start (a browser launch among them): CI_FIX;
 *  - a declared worker secret with no value: its PENDULUM_WORKER_SECRETS entry and where its value goes, and, when
 *    `allowed` (machine.json's `secrets`, machine.mjs machineEnv; null: no such list) leaves out its SOURCE, that list;
 *  - a command that failed: the command, its exit and the tail of its output, when no other gap came with it.
 */
export function gapFixes({ hosts = [], sockets = [], secrets = [], commands = [] }, { route = "local", spec = "", relayed = [], allowed = null } = {}) {
  const rows = [];
  // `relayed`: hosts the worker reaches only through Pendulum's gateway relay (its Vercel AI Gateway or OpenRouter key's), never directly.
  for (const host of hosts.filter((h) => !relayed.includes(h))) {
    if (!isSandboxHost(host)) rows.push({ kind: "host", subject: host, fix: `not a host name a sandbox entry can allow: the command that reaches it ${CI_FIX}` });
    else if (route === "runner") rows.push({ kind: "host", subject: host, fix: `add \`${host}\` to the workflow's allowed_domains input (PENDULUM_ALLOWED_DOMAINS in its env block)` });
    else rows.push({ kind: "host", subject: host, fix: `add \`${host}\` to PENDULUM_LOCAL_DOMAINS (the workflow's env block for every machine, or this shell's for this one)` });
  }
  for (const s of sockets) rows.push({ kind: "socket", subject: s, fix: CI_FIX });
  const entries = parseWorkerSecrets(spec).entries;
  for (const name of secrets) {
    const e = entries.find((x) => x.name === name);
    // `unlisted`: the SOURCE machine.json's `secrets` leaves out, which its fix names first.
    const unlisted = e && allowed && !allowed.includes(e.source) ? e.source : null;
    const listed = unlisted ? `add "${unlisted}" to "secrets" in ~/.cache/pendulum/machine.json (this machine's list of the SOURCEs the worker may get) and ` : "";
    rows.push({ kind: "secret", subject: name, ...(unlisted ? { unlisted } : {}), fix: e ? `PENDULUM_WORKER_SECRETS has \`${e.name}=${e.source}\`: ${listed}export ${e.source} in the shell that runs \`pendulum serve\`` : `add \`${name}=SOURCE\` to PENDULUM_WORKER_SECRETS and export SOURCE in the shell that runs \`pendulum serve\`` });
  }
  // A failed command whose run met a refusal is that refusal's: its fix is the row above.
  const explained = hosts.length + sockets.length > 0;
  for (const c of commands) {
    if (c.ok) continue;
    const status = commandStatus(c);
    if (explained && c.refused) continue;
    rows.push({ kind: "command", subject: `${c.step}: ${c.command}`, fix: `${c.command} ${status}; its output ends:\n${String(c.tail || "").trim()}` });
  }
  return rows;
}

/**
 * How a probed command ended: passed, timed out, its exit code, or "failed" with none (installDeps gives its reason,
 * which is the command's tail, and no code).
 */
export const commandStatus = (c) => (c.ok ? "passed" : c.timedOut ? "timed out" : c.code === null || c.code === undefined ? "failed" : `exited ${c.code}`);

/** The gap kinds that hold serve's new starts: the sandbox's own, which no Objective can get past. */
export const HOLDING_GAPS = ["host", "socket", "secret"];

/** Whether a probe's gap rows hold new starts: a sandbox gap does; a command that failed on its own (a red default branch, a flaky install) never does. */
export const holdsStarts = (rows = []) => rows.some((r) => HOLDING_GAPS.includes(r.kind));

/**
 * Serve's decision before it starts NEW Objectives (#805, #908): `recorded`, the probe record kept for this clone (null
 * for none: {key, hold, gaps}); `current`, probeInputs' key now; `running`, whether a probe runs now. Returns {start,
 * rerun, line}: `rerun` when the inputs changed (or no probe ran yet) and none is running. Only a gap a probe of these
 * same inputs found holds new starts (`start` false, `line` the hold's log line): while the probe of new inputs runs,
 * starts go on, and serve stops a work stage it started meanwhile once that probe finds a sandbox gap (Local.probeGate).
 * A probe that met only failed commands, or could not run at all (its record's `error`), holds nothing. Reviews, resumes
 * and running Objectives are never this decision's: a gap holds only the new work starts that would meet it.
 */
export function probeHold({ recorded = null, current, running = false }) {
  const same = !!recorded && recorded.key === current;
  if (same && recorded.hold) return { start: false, rerun: false, line: `the sandbox probe found ${recorded.gaps ?? "?"} sandbox gap(s) (a refused host or socket, a missing worker secret): no new Objective starts here until a probe passes; pendulum doctor --probe names each with its fix` };
  if (same) return { start: true, rerun: false, line: null };
  return { start: true, rerun: !running, line: `the sandbox probe runs (${recorded ? "the lockfile, install, validation or hosts settings changed" : "none has run for this clone yet"}): new Objectives start meanwhile, and one it then finds a sandbox gap for is stopped and Blocked naming it` };
}

/**
 * The sandbox gap a resumed work stage would meet (#908): one a probe of the current inputs (`current`, the key) found
 * and holds starts for (`recorded`, the clone's probe record). A stage started before the gap was found and resumed after
 * (a lapse, a Block that failed to post, a usage-limit pause, a serve restart) meets it as a new start would: null for none.
 */
export const resumeGap = ({ recorded, current }) => (recorded && recorded.key === current && recorded.hold ? probeStopReason(recorded) : null);

/** The key of that Block's comment (its marker's id), so a repeat updates one comment and a drill can find it. */
export const PROBE_STOP_KEY = "sandbox-probe";

/** The Blocked reason of a work stage serve started while a probe ran that then found a sandbox gap (Local.probeGate). */
export const probeStopReason = (record) => `this work stage started while the sandbox probe of the repository's current lockfile and settings ran, and that probe found ${record?.gaps ?? "?"} sandbox gap(s) (a refused host or socket, a missing worker secret) the stage would meet, so it was stopped; \`pendulum doctor --probe\` names each with its fix, and new work starts once a probe passes`;

/** The probe record for `dev`, or null when none can be read. */
export function readProbe(dev) {
  try {
    const r = JSON.parse(readFileSync(probeFile(dev), "utf8"));
    return r && typeof r.key === "string" ? r : null;
  } catch {
    return null;
  }
}

/** Keeps `record` as the clone's probe record, replaced whole. */
export function writeProbe(dev, record) {
  pendulumDir(dev);
  const f = probeFile(dev);
  const tmp = `${f}.${process.pid}`;
  // The commands ran with the worker's shell secrets: every held one is redacted before anything is written.
  writeFileSync(tmp, `${JSON.stringify(redactSecrets(record), null, 2)}\n`);
  renameSync(tmp, f);
  return f;
}

/**
 * The probe's record as doctor's rows ({name, status, detail, fix}): one PASS or FAIL per command it ran, then one
 * FAIL per gap with its fix.
 */
export function probeRows(given) {
  // Printed by doctor and setup: every held secret redacted first.
  const record = redactSecrets(given);
  const rows = (record.commands || []).map((c) => ({ name: `probe: ${c.step}`, status: c.ok ? "PASS" : "FAIL", detail: `${c.command}: ${commandStatus(c)} in the local worker's sandbox`, fix: c.ok ? "" : "the gap rows below name the fix" }));
  for (const g of record.rows || []) rows.push({ name: `probe gap: ${g.kind}`, status: "FAIL", detail: g.subject, fix: g.fix });
  // The launcher's own failure is no gap of the repository's.
  if (record.error) rows.push({ name: "probe", status: "WARN", detail: record.error, fix: "check that srt runs here (doctor's sandbox rows), then run doctor --probe again" });
  if (!rows.length && !record.error) rows.push({ name: "probe", status: "PASS", detail: "no setup, install or validation command to run", fix: "" });
  return rows;
}

/** The record each probe run keeps in its own directory: its process, so a later run can tell a dead run's folder. */
export const PROBE_OWNER = "owner.json";

/**
 * The `probe-*` folders under `root` (a clone's .pendulum) a crashed run left: not `current`, and whose owner's process
 * is gone (`alive(pid)` false) or which are older than `maxAgeMs` (the stage's wall clock), by their owner record's
 * start or, with none, the folder's own time. Names only.
 */
export function staleProbeDirs(root, { current = null, now = Date.now(), maxAgeMs, alive = pidAlive, read = (f) => readFileSync(f, "utf8"), list = (d) => readdirSync(d), mtime = (d) => statSync(d).mtimeMs } = {}) {
  let names;
  try {
    names = list(root).filter((n) => /^probe-[A-Za-z0-9]{6}$/.test(n) && n !== current);
  } catch {
    return [];
  }
  return names.filter((n) => {
    let owner = null;
    try {
      owner = JSON.parse(read(join(root, n, PROBE_OWNER)));
    } catch {
      owner = null;
    }
    const since = Number(owner?.startedAt) || (() => {
      try {
        return mtime(join(root, n));
      } catch {
        return 0;
      }
    })();
    if (now - since > maxAgeMs) return true;
    return !!owner && !alive(owner.pid);
  });
}

/** Whether a process with `pid` lives on this machine. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
