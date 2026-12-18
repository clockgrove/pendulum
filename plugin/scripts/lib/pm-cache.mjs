// Local mode's package-manager cache (#1034): the package manager a repository pins in package.json's `packageManager`
// (`pnpm@12.18.0+sha512.…`), fetched once per machine and version by Pendulum's own process, outside every sandbox, and
// laid into each stage's own Corepack home as a copy, so a stage whose version is cached makes no request for it. Every
// Objective's Corepack home stays its own (local.mjs stageEnv): a home shared between Objectives would let one plant
// code in another, so the shared copy lives in ~/.cache/pendulum, which no sandbox may write, and a stage only ever gets
// a copy of it.
//
// What is accepted: `name@semver(+algo.hex)` for pnpm, npm and Yarn 1, the managers Corepack fetches from the npm
// registry; never a URL (Yarn 2 and later come from repo.yarnpkg.com, so Corepack fetches those in the stage). The
// download and its layout are Corepack's own (`corepack install -g --cache-only`, which runs no package manager), which
// checks it against packageManager's hash when it names one, else against the registry's signed integrity. A manager whose platform binary ships as an optional dependency (pnpm 11 and later) fetches it on first run;
// the dependency that matches this machine (its `os`, `cpu` and `libc`, as npm decides) is laid beside it from the
// registry, checked against its `dist.integrity`, where the manager looks before it downloads one. Nothing here runs the
// package manager.
import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { dropOwned, ownedTemp, sweepOwned } from "./fsafe.mjs";
import { exec, whichSync } from "./proc.mjs";
import { UNTAR } from "./untar.mjs";

/** The machine's cache: `<name>/<version>/<algo>/`, a Corepack install folder (its `.corepack` record names the hash it checked). */
export const managerCacheDir = (home = homedir()) => join(home, ".cache", "pendulum", "package-managers");

/** The registry every manager and dependency here comes from. */
export const REGISTRY = "https://registry.npmjs.org";

const SPEC = /^(pnpm|npm|yarn)@((\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+(sha1|sha224|sha256|sha384|sha512)\.([0-9a-f]+))?$/;

/**
 * packageManager's value as `{name, version, hash}` (`hash`: `algo.hex`, or null when it names none), or null when it
 * is not `name@semver(+hash)` of a manager Corepack fetches from the npm registry.
 */
export function managerOf(value) {
  const m = SPEC.exec(String(value ?? ""));
  if (!m || (m[1] === "yarn" && m[3] !== "1")) return null;
  return { name: m[1], version: m[2], hash: m[4] ? `${m[4]}.${m[5]}` : null };
}

/**
 * The manager the clone's package.json pins (managerOf), or null. The file is read without following a link: the
 * clone is the sandbox's to write.
 */
export function cloneManager(clone) {
  let fd;
  try {
    fd = openSync(join(clone, "package.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return null;
    return managerOf(JSON.parse(readFileSync(fd, "utf8")).packageManager);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether a package's `os`, `cpu` or `libc` list allows `value`, as npm reads one (`!x` excludes; no list allows all). */
const allows = (list, value) => {
  if (!Array.isArray(list) || !list.length) return true;
  if (list.includes(`!${value}`)) return false;
  const only = list.filter((x) => !String(x).startsWith("!"));
  return !only.length || only.includes(value);
};

/** This machine as npm matches an optional dependency to it. `libc` on Linux only, as npm checks it. */
export const hostPlatform = () => ({ os: process.platform, cpu: process.arch, libc: process.platform === "linux" ? (process.report?.getReport().header.glibcVersionRuntime ? "glibc" : "musl") : null });

/** Whether a package's registry record (`os`, `cpu`, `libc`) installs on `host` (hostPlatform). */
export const fitsHost = (pkg, host) => allows(pkg.os, host.os) && allows(pkg.cpu, host.cpu) && (host.libc === null || allows(pkg.libc, host.libc));

/** `sha512-<base64>` (a registry integrity) as Corepack's `sha512.<hex>`, or null for another form. */
export const integrityHash = (integrity) => {
  const m = /^sha512-([A-Za-z0-9+/]+=*)$/.exec(String(integrity ?? ""));
  return m ? `sha512.${Buffer.from(m[1], "base64").toString("hex")}` : null;
};

/**
 * The longest one fill may take, every request and Corepack's download included: past it the fill is given up and the
 * stage starts, its own Corepack fetching the version. Its download is a few MB plus the platform binary (about 20 MB
 * packed for pnpm 12), seconds on a working connection.
 */
export const FILL_MS = 120_000;

/** How long a failed fill is remembered: stages starting meanwhile go straight to their own Corepack instead of waiting on it again. */
export const FILL_FAILED_MS = 5 * 60_000;

/** A package's registry record for one exact version. */
async function record(fetchFn, name, version, signal) {
  const res = await fetchFn(`${REGISTRY}/${name.replaceAll("/", "%2f")}/${version}`, { headers: { accept: "application/json" }, signal });
  if (!res.ok) throw new Error(`${REGISTRY} answered ${res.status} for ${name}@${version}`);
  return res.json();
}

/**
 * The optional dependencies of the package in `dir` that install on `host`, each fetched from the registry by its exact
 * version, checked against the record's `dist.integrity` and unpacked to `dir/node_modules/<name>`. The records are read
 * together. A range or a dependency for another platform is left out: the manager fetches what it still needs itself.
 */
async function layPlatform(dir, { fetchFn, host, signal, until }) {
  const deps = Object.entries(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).optionalDependencies || {}).filter(([name, version]) => /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name) && /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(String(version)));
  const records = await Promise.all(deps.map(([name, version]) => record(fetchFn, name, version, signal)));
  for (const [i, [name, version]] of deps.entries()) {
    const rec = records[i];
    if (!fitsHost(rec, host)) continue;
    const res = await fetchFn(`${REGISTRY}/${name}/-/${name.split("/").at(-1)}-${version}.tgz`, { signal });
    if (!res.ok) throw new Error(`${REGISTRY} answered ${res.status} for ${name}@${version}'s tarball`);
    const tgz = Buffer.from(await res.arrayBuffer());
    const got = `sha512.${createHash("sha512").update(tgz).digest("hex")}`;
    if (got !== integrityHash(rec.dist?.integrity)) throw new Error(`${name}@${version}'s tarball does not match the registry's integrity`);
    const into = join(dir, "node_modules", ".unpack");
    mkdirSync(into, { recursive: true });
    const r = await exec(process.execPath, ["-e", UNTAR, into, "0"], { input: gunzipSync(tgz), timeoutMs: until(), signal });
    if (r.code !== 0) throw new Error(`${name}@${version} could not be unpacked: ${String(r.stderr).trim().slice(0, 200)}`);
    // A registry tarball holds one top folder (`package/` as npm packs it).
    const top = readdirSync(into, { withFileTypes: true });
    if (top.length !== 1 || !top[0].isDirectory()) throw new Error(`${name}@${version}'s tarball does not hold one top folder`);
    mkdirSync(dirname(join(dir, "node_modules", name)), { recursive: true });
    renameSync(join(into, top[0].name), join(dir, "node_modules", name));
    rmSync(into, { recursive: true, force: true });
  }
}

/** The fills running in this process, by cache key: Objectives starting together share one. */
const FILLING = new Map();
/** The fills that failed in this process, by cache key: `{at, error}`, kept FILL_FAILED_MS. */
const FAILED = new Map();

/** The hash algorithm a spec is checked with: packageManager's, else Corepack's own (sha512). */
const algoOf = (spec) => (spec.hash ? spec.hash.split(".")[0] : "sha512");

/** The cache folder for `spec`: by name, version and hash algorithm, so a pin of another algorithm never meets it. */
export const managerDir = (spec, root = managerCacheDir()) => join(root, spec.name, spec.version, algoOf(spec));

/**
 * The cache folder for `spec` (managerOf, managerDir), filled when it is not there yet: Corepack, outside every sandbox,
 * fetches the version into a fresh folder of Pendulum's and checks it, against packageManager's hash when it names
 * one, else against the registry's integrity after checking the registry's signature of it (Corepack's own check, which
 * a hash given to it would skip). The platform binary is laid beside it (layPlatform), and the folder is renamed into
 * place whole. Returns the folder. Throws when it cannot be filled within FILL_MS, or failed in the last
 * FILL_FAILED_MS; the stage's own Corepack then fetches the version as before.
 */
export function fillManager(spec, { root = managerCacheDir(), fetchFn = globalThis.fetch, corepack = whichSync("corepack"), env = {}, host = hostPlatform(), now = Date.now } = {}) {
  const dir = managerDir(spec, root);
  if (existsSync(join(dir, ".corepack"))) return Promise.resolve(dir);
  const key = dir;
  const failed = FAILED.get(key);
  if (failed && now() - failed.at < FILL_FAILED_MS) return Promise.reject(failed.error);
  if (!FILLING.has(key)) {
    const filling = (async () => {
      if (!corepack) throw new Error("corepack is not on this machine's PATH");
      const endAt = now() + FILL_MS;
      const until = () => Math.max(1000, endAt - now());
      const signal = AbortSignal.timeout(FILL_MS);
      mkdirSync(root, { recursive: true });
      // What a killed fill left: its process is gone.
      sweepOwned(root, /^\.fill-/);
      const staging = ownedTemp(root, ".fill-");
      const at = `${spec.name}@${spec.version}${spec.hash ? `+${spec.hash}` : ""}`;
      try {
        const home = join(staging, "home");
        const r = await exec(corepack, ["install", "-g", "--cache-only", at], { cwd: staging, timeoutMs: until(), signal, env: { PATH: env.PATH || process.env.PATH, HOME: env.HOME || homedir(), ...proxyEnv(env), COREPACK_HOME: home, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_DEFAULT_TO_LATEST: "0" } });
        if (r.code !== 0) throw new Error(`corepack could not fetch ${spec.name}@${spec.version} (${r.timedOut || r.stopped ? `not done within ${FILL_MS / 1000} s` : `exit ${r.code ?? "on a signal"}`}): ${String(r.stderr || r.stdout).trim().split("\n").at(-1)?.slice(0, 200)}`);
        const got = join(home, "v1", spec.name, spec.version);
        const hash = managerHash(got);
        if (!hash || (spec.hash ? hash !== spec.hash : algoOf({ hash }) !== "sha512")) throw new Error(`corepack's ${spec.name}@${spec.version} does not carry the hash it was checked against`);
        await layPlatform(got, { fetchFn, host, signal, until });
        mkdirSync(dirname(dir), { recursive: true });
        try {
          renameSync(got, dir);
        } catch (e) {
          // Another process filled it meanwhile: its folder is as good.
          if (!existsSync(join(dir, ".corepack"))) throw e;
        }
        return dir;
      } finally {
        dropOwned(staging);
      }
    })()
      .catch((error) => {
        FAILED.set(key, { at: now(), error });
        throw error;
      })
      .finally(() => FILLING.delete(key));
    FILLING.set(key, filling);
  }
  return FILLING.get(key);
}

/** The proxy settings Pendulum's own requests go through, for Corepack's. */
const PROXY_ENV = new Set(["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"]);
const proxyEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => PROXY_ENV.has(k)));

/** The hash a Corepack install folder's `.corepack` record names (`algo.hex`), or null. */
export const managerHash = (dir) => {
  try {
    const h = JSON.parse(readFileSync(join(dir, ".corepack"), "utf8")).hash;
    return typeof h === "string" ? h : null;
  } catch {
    return null;
  }
};

/** `root` joined with `parts`, or null when one of the parts there is a link (lstat): never a path a link redirects. */
const plainPath = (root, parts) => {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
  }
  return dir;
};

// A clone of each file where the filesystem can (reflink), else a copy; a link is never copied (seed.mjs does the same).
const COPY = { recursive: true, mode: constants.COPYFILE_FICLONE, filter: (src) => !lstatSync(src).isSymbolicLink() };

/**
 * Lay the cached folder `dir` (fillManager) into a stage's Corepack home as its own copy, where its Corepack finds the
 * version without a request. The copy is made whole in a folder of Pendulum's beside the home (its parent, the
 * Objective's directory, which no sandbox writes), then renamed into place: the stage's home, which its sandbox writes,
 * only ever sees that one rename, never a copy in progress whose path a link planted meanwhile could redirect. Refused,
 * with the reason, when packageManager names a hash the cached copy was not checked against, or when a part of the
 * stage's path to it is a link. Returns `{laid}` (the stage's folder) or `{refused}`.
 */
export function layManager(spec, dir, corepackHome) {
  const cached = managerHash(dir);
  if (!cached) return { refused: `the cached ${spec.name}@${spec.version} has no hash record` };
  if (spec.hash && spec.hash !== cached) return { refused: `packageManager names ${spec.hash.split(".")[0]} hash ${spec.hash.slice(0, 20)}…, and the cached ${spec.name}@${spec.version} was checked against ${cached.slice(0, 20)}…` };
  const linked = { refused: `a link stands in the stage's Corepack home on the way to ${spec.name}/${spec.version}` };
  if (!plainPath(corepackHome, ["v1", spec.name, spec.version])) return linked;
  const staging = ownedTemp(dirname(corepackHome), ".corepack-lay-");
  try {
    const copy = join(staging, "copy");
    cpSync(dir, copy, COPY);
    mkdirSync(join(corepackHome, "v1", spec.name), { recursive: true });
    // Read again just before the rename: the parent the rename goes through is a plain folder.
    const target = plainPath(corepackHome, ["v1", spec.name, spec.version]);
    if (!target) return linked;
    rmSync(target, { recursive: true, force: true });
    renameSync(copy, target);
    return { laid: target };
  } finally {
    dropOwned(staging);
  }
}
