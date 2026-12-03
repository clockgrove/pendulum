#!/usr/bin/env node
// The Vercel adapter's SDK, @vercel/sandbox, installed on first use from the lockfile in vercel/ beside this file, never
// into the plugin: Claude Code's plugin installer refuses a package.json with npm `overrides` (the zod one there), and
// Codex and Copilot installs run no npm at all. `npm ci --ignore-scripts` (the lockfile exactly as pinned, the override
// applied, no package's install scripts) runs in a temp directory under Pendulum's cache, which is then renamed to
// ~/.cache/pendulum/adapters/vercel/<SHA-256 of the lockfile>; the rename is atomic, so two processes installing at once
// leave one whole copy, and the `installed.json` in it says the install finished. A later use finds it and runs no npm;
// a changed lockfile is another folder, installed again. The SDK is imported from there by absolute path.
// `node vercel-sdk.mjs` runs the same install by hand and prints the folder.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dropOwned, ownedTemp, sweepOwned, writeNew } from "../fsafe.mjs";
import { SandboxError } from "./sandbox.mjs";

/** The adapter's package.json and package-lock.json: the one pin of @vercel/sandbox (Dependabot keeps it current). */
export const VERCEL_SDK_SOURCE = fileURLToPath(new URL("./vercel/", import.meta.url));
const PACKAGE = "@vercel/sandbox";
const MARK = "installed.json";
/** The install, as a person would run it in the folder (sdkCommand names this file instead, which does all of it). */
export const NPM_CI = ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev"];
const INSTALL_MS = 10 * 60_000;
/** What npm keeps from the caller's environment: where it runs, the network and its own config; no secret of Pendulum's. */
const NPM_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|LC_[A-Z]+|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY|npm_config_\w+|NPM_CONFIG_\w+)$/;

/** Where the installs live: Pendulum's cache, which no sandbox may write (never ~/.config/pendulum, which holds keys). */
export const sdkCacheDir = (home = homedir()) => join(home, ".cache", "pendulum", "adapters", "vercel");

/** The command that installs the SDK by hand: this file, which runs the same install. */
export const sdkCommand = () => `node "${fileURLToPath(import.meta.url)}"`;

/** The install for the lockfile in `source`: {key (the lockfile's SHA-256), dir, installed, lock (its bytes)}. */
export function vercelSdk({ source = VERCEL_SDK_SOURCE, home = homedir() } = {}) {
  const lock = readFileSync(join(source, "package-lock.json"));
  const key = createHash("sha256").update(lock).digest("hex");
  const dir = join(sdkCacheDir(home), key);
  return { key, dir, installed: existsSync(join(dir, MARK)), lock };
}

const unavailable = (why, cause) => new SandboxError("unavailable", `vercel: ${PACKAGE} is not installed and could not be (${why}); run \`${sdkCommand()}\``, { vendor: "vercel", cause });

/** `npm ci` in `cwd`; rejects with what went wrong in one line (npm missing, its exit and the end of its output). */
function npmCi(cwd, env, signal) {
  return new Promise((resolve, reject) => {
    let tail = "";
    const keep = (b) => {
      tail = (tail + b).slice(-2000);
    };
    // An unref'd timer (spawn's own `timeout` would hold the process open when npm never starts).
    const limit = AbortSignal.timeout(INSTALL_MS);
    const child = spawn("npm", NPM_CI, { cwd, env, signal: signal ? AbortSignal.any([signal, limit]) : limit, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const why = (e) => (e.code === "ENOENT" ? "npm is not on PATH" : limit.aborted ? `npm took over ${INSTALL_MS / 60_000} minutes` : e.name === "AbortError" ? "the install was stopped" : `npm did not start: ${e.code || e.message}`);
    child.on("error", (e) => reject(Object.assign(new Error(why(e)), { cause: e })));
    child.on("close", (code, sig) => {
      if (code === 0) return resolve();
      const last = tail.split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" | ").slice(-400);
      reject(new Error(`\`npm ${NPM_CI.join(" ")}\` ${sig ? `ended by ${sig}` : `exited ${code}`}${last ? `: ${last}` : ""}`));
    });
  });
}

async function install(sdk, { source, home, env, signal }) {
  const base = sdkCacheDir(home);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  // What a killed install left (its process gone) goes first; a live one's temp directory stays.
  sweepOwned(base, /^tmp-[A-Za-z0-9]{6}$/);
  const tmp = ownedTemp(base, "tmp-");
  try {
    // The lockfile's bytes the key was taken from, so the folder's name is the hash of what it installed.
    writeNew(join(tmp, "package-lock.json"), sdk.lock);
    copyFileSync(join(source, "package.json"), join(tmp, "package.json"));
    await npmCi(tmp, env ?? Object.fromEntries(Object.entries(process.env).filter(([k]) => NPM_ENV.test(k))), signal);
    writeNew(join(tmp, MARK), `${JSON.stringify({ package: PACKAGE, lock: sdk.key, at: new Date().toISOString() })}\n`);
    try {
      renameSync(tmp, sdk.dir);
    } catch (e) {
      // Another process finished first: its copy is the same lockfile's. A folder with no mark is no install of ours.
      if (existsSync(join(sdk.dir, MARK))) return sdk.dir;
      if (!existsSync(sdk.dir)) throw e;
      rmSync(sdk.dir, { recursive: true, force: true });
      renameSync(tmp, sdk.dir);
    }
    return sdk.dir;
  } catch (e) {
    throw e instanceof SandboxError ? e : unavailable(e.message, e);
  } finally {
    dropOwned(tmp);
  }
}

const pending = new Map();
/**
 * The SDK's folder for the current lockfile, installed first when it is not there; one install per folder in this
 * process. Throws SandboxError("unavailable") naming the command a person can run. `env` is npm's environment (default:
 * this process's, kept to NPM_ENV); `signal` stops a running install.
 */
export function installVercelSdk({ source = VERCEL_SDK_SOURCE, home = homedir(), env = null, signal = undefined } = {}) {
  let sdk;
  try {
    sdk = vercelSdk({ source, home });
  } catch (e) {
    return Promise.reject(unavailable(`its lockfile could not be read: ${e.code || e.message}`, e));
  }
  if (sdk.installed) return Promise.resolve(sdk.dir);
  if (!pending.has(sdk.dir)) pending.set(sdk.dir, install(sdk, { source, home, env, signal }).finally(() => pending.delete(sdk.dir)));
  return pending.get(sdk.dir);
}

/**
 * The file a package's manifest names for `import`: its `exports` "." entry's `import` condition (a path, or conditions
 * read as `default`, then `node`), else `main`. Throws when it names none.
 */
export function sdkEntry(pkg) {
  const pick = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? (pick(v.default) ?? pick(v.node)) : null);
  const dot = typeof pkg?.exports === "string" ? pkg.exports : pkg?.exports?.["."];
  const entry = (typeof dot === "string" ? dot : pick(dot?.import)) ?? (typeof pkg?.main === "string" ? pkg.main : null);
  if (!entry) throw new Error("no exports import entry and no main");
  return entry;
}

/** The SDK's module ({Sandbox, Snapshot, ...}), installed first when needed (installVercelSdk), by absolute path. */
export async function loadVercelSdk(opts = {}) {
  const dir = await installVercelSdk(opts);
  const at = join(dir, "node_modules", ...PACKAGE.split("/"));
  const manifest = join(at, "package.json");
  let entry;
  try {
    entry = sdkEntry(JSON.parse(readFileSync(manifest, "utf8")));
  } catch (e) {
    throw new SandboxError("unavailable", `vercel: ${PACKAGE}'s manifest, ${manifest}, names no module entry Pendulum can import (${e.code || e.message})`, { vendor: "vercel", cause: e });
  }
  try {
    return await import(pathToFileURL(join(at, entry)).href);
  } catch (e) {
    throw new SandboxError("unavailable", `vercel: the install in ${dir} does not load (${e.code || e.message}); remove that folder and run \`${sdkCommand()}\``, { vendor: "vercel", cause: e });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  installVercelSdk().then(
    (dir) => process.stdout.write(`${dir}\n`),
    (e) => {
      process.stderr.write(`${e.message}\n`);
      process.exit(1);
    },
  );
}
