// Pure logic shared by the Pendulum scripts: no I/O, no GitHub, no harness.
// Everything here is covered by test/ with `node --test`.

import { commandText, splitValidation, validationEntry } from "./inputs.mjs";
import { codeFence } from "./unwrap.mjs";
import { parseToml } from "./toml.mjs";
import { commandRefs as shellRefs, commandWords } from "./shell.mjs";
import { parseYaml } from "./yaml.mjs";
import { BILLING, BILLING_WORDS, UNKNOWN_WHY, addBilling, billingCode, billingRead, billingText, claudeRunningTotals, cutOffStands, passBilling, passRead, rerunRead, refusalCause, refusalFields, unknownOf, unknownRuns, unknownText, usageLimited, modelLimited } from "./usage.mjs";
import { missingSecretsOf } from "./worker-secrets.mjs";
import { lineClock, logTime, whenText } from "./clock.mjs";
import { timeRead } from "./stage-time.mjs";
import { HOSTED } from "./adapters/decider.mjs";

/** usage.mjs refusalCause, which harness.mjs reads too (usage.mjs noResetLimit). */
export { commandText, refusalCause };

// ---------------------------------------------------------------- validation commands

/** Group consecutive unmarked commands together and each `serial:` command alone, ignoring single-test runners. */
export function validationGroups(commands) {
  const groups = [];
  for (const command of commands || []) {
    const { text, serial, named } = validationEntry(command);
    if (named) continue;
    if (!serial && groups.at(-1) && !groups.at(-1).serial) groups.at(-1).commands.push(text);
    else groups.push({ serial, commands: [text] });
  }
  return groups.map((g) => g.commands);
}

// ---------------------------------------------------------------- task card

/** The task card and review list commands exactly as a finding's test can name them. */
export function validationLists(commands) {
  const { whole, named } = splitValidation(commands);
  return { validation: whole.map(commandText).join("; ") || "none", named_tests: named.join("; ") || "none" };
}

/** Render a `{{key}}` template. Every placeholder must be supplied; none may be left. */
export function renderTaskCard(template, values) {
  const missing = new Set();
  const out = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    if (values[key] === undefined || values[key] === null) {
      missing.add(key);
      return "";
    }
    return String(values[key]);
  });
  if (missing.size) throw new Error(`task card: missing values for ${[...missing].join(", ")}`);
  return out;
}

/**
 * The task card's and the fix pass's line on what the setup command runs (setupGuard's `files` and `scripts`), so a
 * worker leaves it alone rather than meet a refused push: at most `max` entries, then how many more, each at most
 * `width` characters and in a code span, with what could break out of one (a backtick, a line break) or read as a
 * template slot or an HTML comment (any angle bracket) replaced. "" with none.
 */
export function setupFilesNote(guard, max = 25, width = 80) {
  if (!guard || (!guard.files?.length && !guard.scripts?.length && !guard.unresolved?.length)) return "";
  const plain = (x) => {
    const t = String(x).replace(/[\r\n\t`]/g, " ").replace(/\{(?=\{)/g, "{ ").replace(/\}(?=\})/g, "} ").replace(/[<>]/g, " ");
    return `\`${t.length > width ? `${t.slice(0, width - 3)}...` : t}\``;
  };
  const files = [...guard.files].sort().map(plain);
  const scripts = guard.scripts.map((x) => plain(`${x.pkg === "*" ? "any package.json" : x.pkg} scripts.${x.name}`));
  const cut = (xs, room) => `${xs.slice(0, room).join(", ")}${xs.length > room ? ` and ${xs.length - room} more` : ""}`;
  const room = Math.min(files.length, max);
  const lines = [];
  if (files.length) lines.push(`Setup's files, don't change them or anything under them: ${cut(files, room)}.`);
  if (scripts.length) lines.push(`Setup's package.json scripts, don't change them: ${cut(scripts, Math.max(max - room, Math.min(scripts.length, 5)))}.`);
  if (lines.length) lines.push("Setup runs them as the runner from the default branch, so Pendulum refuses a push that changes one.");
  if (guard.unresolved?.length) lines.push("Setup also runs what Pendulum cannot name, so Pendulum refuses every push until a person fixes the setup command.");
  return lines.join(" ");
}

/**
 * The task card's list of the issue's acceptance entries (acceptanceEntries, #858): each by the id plan.json names it
 * by, with the start of its text (its whole text is in $PENDULUM_IN/acceptance.json). Placeholder-like braces and angle
 * brackets are spaced out, as setupFilesNote does.
 */
export function acceptanceNote(body) {
  const entries = acceptanceEntries(body);
  if (!entries.length) return "The issue has no Acceptance entries.";
  const plain = (t) => String(t).replace(/\{(?=\{)/g, "{ ").replace(/\}(?=\})/g, "} ").replace(/[<>]/g, " ");
  return `The issue's acceptance entries, by id: ${idList(entries.map((e) => ({ id: plain(e.id), text: plain(e.text) })))}`;
}

/** Each of `list` ({id, text}) as `id — ` and the first `width` characters of its text, joined by "; ", as a sentence (#858). */
export const idList = (list, width = 80) => {
  const s = list
    .map((x) => {
      const t = String(x.text ?? "").replace(/\s+/g, " ").trim();
      return `${x.id} — ${t.length > width ? `${t.slice(0, width - 1)}…` : t}`;
    })
    .join("; ");
  return /[.!?…]$/.test(s) ? s : `${s}.`;
};

/** How the active command tool can report a terminal status to the worker. */
export const commandCompletion = {
  codex: "Before a required long generation or validation, commit the intended source changes on the Objective branch and verify the source worktree is clean. Keep incomplete generated files and private evidence out of that source commit. Run each command once in the foreground. When the shell offers `exec_command` and `write_stdin`, start a long command with a short `yield_time_ms`. When it returns a running session ID, wait on that session with `write_stdin` and empty input, two minutes at a time, until it returns an exit code, keeping this turn open. Shell `&` acknowledges only the launch. Use the repository's command-evidence recorder when available. If the shell has no session handle, run through that recorder with a foreground timeout covering the command, or use a repository-supported supervised run that provides a terminal result. If neither can finish within this pass, report the missing evidence. If a session is lost, recover its matching terminal result, or confirm the old process stopped and rerun. If completion cannot be established, record the command as unproven.",
  claude: "Run commands in the foreground with a timeout that covers them. For a command longer than the foreground limit, start a background task and wait for its completion notification, with other work or by ending your turn. Never wait in a shell loop or poll a background task.",
  other: "Run each command once using the shell's documented foreground or terminal-session mechanism and collect its exit status before ending this turn.",
};

/**
 * The values the task card needs, from the job's inputs. `setupGuard`: what the setup command runs (setupFilesNote).
 * `maxParts`: the repository's max_parts (6 by default, handoff.mjs MAX_PARTS). `issueBody`: its acceptance entries
 * (acceptanceNote).
 */
export function taskCardValues({ issue, maxUsd, timeoutMinutes, validation, budgetCommand, protectedPaths, harness = null, ciChecks = [], setupGuard = null, maxParts = 6, issueBody = "" }) {
  const hours = Math.round((Number(timeoutMinutes) / 60) * 10) / 10;
  const checks = (ciChecks || []).filter(Boolean);
  const budget = budgetCommand && budgetCommand.trim() ? budgetCommand.trim() : "";
  return {
    issue: String(issue),
    usd: String(maxUsd),
    hours: String(hours),
    max_parts: String(maxParts),
    ...validationLists(validation),
    command_completion: commandCompletion[harness] ?? commandCompletion.other,
    // Once by the builder too: a red it would have seen costs a whole fix pass in a new session (#1948).
    validation_note: `While you work, run the tests of what you just wrote or changed. ${splitValidation(validation).whole.length ? "Once the change is finished, run the validation commands once, fix what they show, and run again only what was red" : "Before you stop, run the tests your change touches, not the whole suite"}. Pendulum's own validation of the head it pushes is what counts: ${checks.length ? `the repository's required check${checks.length > 1 ? "s" : ""} (${checks.join(", ")}), run by CI in parallel` : `every validation command${budget ? " and the budget command" : ""}, each red sent back to you`}.`,
    budget_command: budget || "none",
    protected_paths: protectedPaths.join(", "),
    setup_files: setupFilesNote(setupGuard) ? ` ${setupFilesNote(setupGuard)}` : "",
    branch: `pendulum/${issue}`,
    acceptance: acceptanceNote(issueBody),
  };
}

/** Where GitHub reads workflows from: a token without the Workflows permission may not create or update a file here. */
export const WORKFLOWS_DIR = ".github/workflows/";

/** The protected list: Pendulum's fixed entries plus the repository's additions, deduped. */
export const PENDULUM_PROTECTED = [
  ".github/",
  "CODEOWNERS",
  ".agents/skills/",
  ".claude/",
  ".codex/",
];

export function protectedPaths(additions = []) {
  const all = [...PENDULUM_PROTECTED, ...additions.map((p) => p.trim()).filter(Boolean)];
  return [...new Set(all)];
}

/**
 * Why a red head a fix pass left unchanged gets no fresh worker pass before the stage Blocks (session.mjs
 * validationLoop), or "" when it gets one. Only a red that is the work's (unchangedBlock's cause `work`; an outage or a
 * setup gap is no code's to fix), once per head in a stage (`tried`: the heads already given one), and only when what is
 * left can carry a whole pass: with `maxUsd` set, `leftUsd` at least `needUsd` (what the fix pass cost: Codex has no
 * in-run cap, so a sliver would be overspent), and `leftMs` of the wall clock at least `needMs` (a pass, its checks
 * and the exit's reserve).
 */
export function freshPassDenied({ cause, head, tried, maxUsd, leftUsd, needUsd = 0, leftMs, needMs = 60_000 }) {
  if (cause !== "work") return `the red is not the work's (${cause})`;
  if (tried?.has(head)) return "a fresh worker pass already ran on this head";
  if (maxUsd > 0 && !(leftUsd > 0)) return "max_usd is spent";
  if (maxUsd > 0 && leftUsd < needUsd) return `$${leftUsd.toFixed(2)} of max_usd is left, under the fix pass's $${needUsd.toFixed(2)}`;
  if (!(leftMs >= needMs)) return `${spanText(leftMs)} of the stage's wall clock is left, under a pass, its checks and the exit (${spanText(needMs)})`;
  return "";
}
const spanText = (ms) => (ms < 120_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/**
 * Whether a protected entry covers `path` (from the repository root). A directory entry ends with `/` and matches from
 * the root; a file entry matches at any depth (`build.mjs` covers `packages/web/build.mjs`) unless it starts with `/`,
 * which anchors it at the root (`/build.mjs` covers `build.mjs` only). A leading `./` is dropped and anchors nothing.
 * session.mjs configureGit's commit hook matches the same way.
 */
export function protectedCovers(rule, path) {
  const kept = rule.replace(/^\.\//, "");
  const root = kept.startsWith("/");
  const clean = kept.replace(/^\/+/, "");
  if (!clean) return false;
  if (clean.endsWith("/")) return path.startsWith(clean);
  return path === clean || (!root && path.endsWith(`/${clean}`));
}

/**
 * The Blocked reason for commits on protected paths: the fix is the hand-over (handover.mjs), the change made in
 * $PENDULUM_HANDOVER, never in a commit.
 */
export const protectedReason = (hits) => `touched protected path ${hits.join(", ")}; Pendulum never pushes a protected path: the worker makes the change in $PENDULUM_HANDOVER and Pendulum hands it over (pendulum-deliver-pr), so resume to rerun`;

/**
 * The push refusal for what the `setup` command runs (setupGuard) that a branch changed (`hits`: paths, or `<path>
 * scripts.<name>`), or, with `unresolved`, for a setup command whose runs cannot all be named.
 */
export const setupGuardReason = (hits, unresolved = []) =>
  unresolved.length
    ? `the setup command runs ${unresolved.slice(0, 3).join("; ")}${unresolved.length > 3 ? ` and ${unresolved.length - 3} more` : ""}, which Pendulum cannot resolve to repository files, so it cannot tell whether this push changes what runs as the runner beside the App's key; name each file literally in the command, or move the command into a script file`
    : `changed ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ` and ${hits.length - 5} more` : ""}, which the setup command runs as the runner beside the App's key: a worker's change to it would run there once merged, so Pendulum never pushes one; a person changes it on the default branch`;

/** Changed files that fall under a protected path (protectedCovers). */
export function protectedTouched(files, protectedList) {
  const hits = [];
  for (const file of files) {
    const path = file.replace(/^\.\//, "");
    if (protectedList.some((rule) => protectedCovers(rule, path))) hits.push(path);
  }
  return hits;
}

// ------------------------------------------------------------ fix-pass scope

// Toolchain, lockfile and CI configuration: what a fix pass (after a red, or answering the review) may change only when
// its scope reaches it (fixScopeRefused), or when the fence check judges the change part of fixing the red (outbox.mjs
// box.outside, fence-check.mjs). `.github/` is not here: it is a protected path, refused for every pass.
const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "deno.lock", "Cargo.lock", "go.sum", "go.work.sum", "poetry.lock", "uv.lock", "pdm.lock", "Pipfile.lock", "pixi.lock", "conda-lock.yml", "Gemfile.lock", "composer.lock", "mix.lock", "pubspec.lock", "Package.resolved", "Podfile.lock", "flake.lock", "gradle.lockfile", "packages.lock.json"]);
// Each lockfile and the manifests it is regenerated from: a lockfile beside one of its own manifests in scope is in
// scope (a Cargo.lock beside a package.json is not). packages.lock.json (NuGet) pairs with a project file of any name,
// so it has none here and stays toolchain.
const LOCK_PAIRS = {
  "package-lock.json": ["package.json"], "npm-shrinkwrap.json": ["package.json"], "yarn.lock": ["package.json"], "pnpm-lock.yaml": ["package.json"], "bun.lock": ["package.json"], "bun.lockb": ["package.json"],
  "deno.lock": ["deno.json", "deno.jsonc"], "Cargo.lock": ["Cargo.toml"], "go.sum": ["go.mod"], "go.work.sum": ["go.work"],
  "uv.lock": ["pyproject.toml"], "poetry.lock": ["pyproject.toml"], "pdm.lock": ["pyproject.toml"], "Pipfile.lock": ["Pipfile"], "pixi.lock": ["pixi.toml", "pyproject.toml"], "conda-lock.yml": ["environment.yml"],
  "Gemfile.lock": ["Gemfile"], "composer.lock": ["composer.json"], "mix.lock": ["mix.exs"], "pubspec.lock": ["pubspec.yaml"], "Package.resolved": ["Package.swift"], "Podfile.lock": ["Podfile"], "flake.lock": ["flake.nix"],
  "gradle.lockfile": ["build.gradle", "build.gradle.kts"],
};
const MANIFESTS = new Set(Object.values(LOCK_PAIRS).flat());
const TOOLCHAIN_FILES = new Set([
  // version pins and package-manager configuration
  ".nvmrc", ".node-version", ".bun-version", ".tool-versions", ".python-version", ".ruby-version", ".java-version", ".go-version", ".terraform-version", ".sdkmanrc", "mise.toml", ".mise.toml", "rust-toolchain", "rust-toolchain.toml", "global.json", ".npmrc", ".yarnrc", ".yarnrc.yml", "gradle-wrapper.properties", "maven-wrapper.properties",
  // pnpm 10's settings (overrides, onlyBuiltDependencies, catalogs, patchedDependencies) live here; a change to its
  // `packages` list alone is workspace membership, not toolchain (membershipOnly, fixScopeRefused `membership`)
  "pnpm-workspace.yaml",
  // CI outside .github/, and the hooks git runs
  ".gitlab-ci.yml", ".travis.yml", "azure-pipelines.yml", "bitbucket-pipelines.yml", "Jenkinsfile", "appveyor.yml", ".drone.yml", ".woodpecker.yml", ".pre-commit-config.yaml", "lefthook.yml",
]);
const TOOLCHAIN_DIRS = [".devcontainer/", ".circleci/", ".buildkite/", ".woodpecker/", ".husky/"];
const fileName = (p) => p.split("/").at(-1);
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");

/**
 * Whether a path is toolchain, lockfile or CI configuration (a pin, a lockfile, a CI file, a container), by the exact
 * lists, or a path the repository's `toolchain_paths` setting covers (`paths`, each matched as a protected path is:
 * protectedCovers).
 */
export function toolchainFile(path, paths = []) {
  const p = String(path).replace(/^\.\//, "");
  const name = fileName(p);
  if (LOCKFILES.has(name) || TOOLCHAIN_FILES.has(name)) return true;
  if (/^(Dockerfile|Containerfile)(\..+)?$|\.(Dockerfile|Containerfile)$/.test(name)) return true;
  if (TOOLCHAIN_DIRS.some((d) => p.startsWith(d) || p.includes(`/${d}`))) return true;
  return paths.some((rule) => protectedCovers(rule, p));
}

/** Names the fix-pass fence reads from a plan, including a manifest that puts its adjacent lockfile in scope. */
export const fenceFile = (path, { toolchain, toolchainPaths } = {}) => toolchainFile(path, toolchainPaths) || MANIFESTS.has(fileName(path)) || !!toolchain?.paths.includes(path);

// Dependency lists an install command reads (`pip install -r requirements.txt`): a fix pass adding a dependency changes
// one, so commandPaths leaves them out. Lockfiles stay toolchain through toolchainFile. A list is a `.txt` or `.in` file
// named requirements or constraints (`requirements-dev.txt`, `dev-requirements.txt`, `test_constraints.in`) or under a
// `requirements/` or `constraints/` directory (`requirements/dev.txt`).
const DEPENDENCY_LIST = /^(?:[\w.-]*[-_.])?(?:requirements|constraints)(?:[-_.][\w.-]*)?\.(?:txt|in)$/;
export const dependencyFile = (path) => {
  const name = fileName(path);
  if (MANIFESTS.has(name) || LOCKFILES.has(name) || DEPENDENCY_LIST.test(name)) return true;
  return /\.(?:txt|in)$/.test(name) && path.split("/").slice(0, -1).some((d) => d === "requirements" || d === "constraints");
};

// The package.json fields an install reads where no lockfile governs it, by npm, pnpm, Yarn or Bun: the dependency lists
// and their metadata, the overrides, the workspace layout and catalogs, the package manager and engine pins, platform
// filters, a workspace member's `name`, `version` (a sibling's range picks it or the registry's copy) and `bin` (its links
// in node_modules), and the scripts an install runs.
const INSTALL_FIELDS = [
  "dependencies", "devDependencies", "peerDependencies", "peerDependenciesMeta", "optionalDependencies", "bundleDependencies", "bundledDependencies", "dependenciesMeta",
  "overrides", "resolutions", "patchedDependencies", "trustedDependencies", "catalog", "catalogs", "workspaces", "pnpm", "installConfig",
  "packageManager", "engines", "devEngines", "os", "cpu", "libc", "name", "version", "bin", "directories",
];
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies", "pnpm:devPreinstall"];

// The lockfiles an install of a package.json reads (LOCK_PAIRS); npm's, whose JSON lockfileChanged and lockCovers read;
// pnpm's, whose `importers` lockCovers reads.
const PACKAGE_LOCKS = Object.entries(LOCK_PAIRS).filter(([, manifests]) => manifests.some((m) => m === "package.json")).map(([lock]) => lock);
const NPM_LOCKS = new Set(["package-lock.json", "npm-shrinkwrap.json"]);
const PNPM_LOCK = "pnpm-lock.yaml";

/**
 * How the finding check judges a change to dependency file `path` (dependencyFile): `npm-lock` (lockfileChanged),
 * `lockfile` (any other lockfile: any change counts), `package` (a package.json: governingLock, then
 * packageOutsideLockChanged or packageInstallChanged), or `other` (any change counts).
 */
export const dependencyKind = (path) => {
  const name = fileName(String(path));
  if (NPM_LOCKS.has(name)) return "npm-lock";
  return LOCKFILES.has(name) ? "lockfile" : name === "package.json" ? "package" : "other";
};

/** The paths a lockfile governing package.json `path` could sit at (PACKAGE_LOCKS), its own directory's first, then each one up. */
export function lockCandidates(path) {
  const dirs = String(path).replace(/^\.\//, "").split("/").slice(0, -1);
  const out = [];
  for (let k = dirs.length; k >= 0; k -= 1) out.push(...PACKAGE_LOCKS.map((l) => [...dirs.slice(0, k), l].join("/")));
  return out;
}

/**
 * The keys of a pnpm-lock.yaml's top-level `importers` (its projects, `.` the lockfile's own directory), read line by
 * line from every `importers:` block at column 0, in every document (recent pnpm writes one for its own dependencies
 * before a `---` and the lockfile proper): [] when it has none; null when a line two spaces in under one is not a plain or
 * quoted key, alone or with `{}`.
 */
export function pnpmImporters(text) {
  if (typeof text !== "string") return null;
  const keys = new Set();
  let inImporters = false;
  for (const raw of text.split("\n")) {
    const l = raw.at(-1) === "\r" ? raw.slice(0, -1) : raw;
    if (l.trim() === "" || l.trimStart()[0] === "#") continue;
    if (l[0] !== " ") {
      inImporters = l === "importers:";
      continue;
    }
    if (!inImporters || l[1] !== " " || l[2] === " ") continue;
    const end = l.at(-1) === ":" ? -1 : l.slice(-4) === ": {}" ? -4 : 0;
    if (!end) return null;
    let key = l.slice(2, end);
    if ((key[0] === "'" || key[0] === '"') && key.length > 1 && key.at(-1) === key[0]) key = key.slice(1, -1);
    else if (key[0] === "'" || key[0] === '"' || key.split(": ").length > 1 || key.at(-1) === " ") return null;
    keys.add(key);
  }
  return [...keys];
}

/**
 * Whether lockfile `lock` (its text `text`) records package.json `path` as one of its projects: one in its own directory
 * does; an ancestor's npm lockfile only with a `packages` entry for the directory, its pnpm-lock.yaml only with an
 * `importers` key for it (pnpmImporters); any other ancestor's (Yarn's, Bun's), or one that cannot be read, does not.
 */
export function lockCovers(lock, text, path) {
  const dir = dirOf(String(path).replace(/^\.\//, ""));
  const root = dirOf(lock);
  if (dir === root) return true;
  if (!dir.startsWith(root)) return false;
  const rel = dir.slice(root.length, -1);
  const name = fileName(lock);
  if (NPM_LOCKS.has(name)) {
    const doc = jsonObject(text);
    return !!doc?.packages && typeof doc.packages === "object" && Object.hasOwn(doc.packages, rel);
  }
  return name === PNPM_LOCK && !!pnpmImporters(text)?.some((k) => k === rel);
}

/** The lockCandidates in `present` whose text lockCovers needs: an npm or pnpm lockfile above the package.json's directory. */
export const coverReads = (path, present) => present.filter((c) => dirOf(c) !== dirOf(String(path).replace(/^\.\//, "")) && (NPM_LOCKS.has(fileName(c)) || fileName(c) === PNPM_LOCK));

/**
 * The lockfiles that govern package.json `path`, given `present` (the lockCandidates paths there at both ends of the
 * change) and `texts` (each one's text at the head, by path, for coverReads): the nearest that records it as a project
 * (lockCovers), each such one in that directory; [] for none.
 */
export function governingLock(path, present, texts = new Map()) {
  const have = new Set(present);
  const byDir = new Map();
  for (const c of lockCandidates(path)) if (have.has(c) && lockCovers(c, texts.get(c), path)) byDir.set(dirOf(c), [...(byDir.get(dirOf(c)) ?? []), c]);
  return [...byDir.values()][0] ?? [];
}

export const jsonObject = (text) => {
  if (typeof text !== "string") return null;
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  }
};

// What a lockfile does not record of a package.json, so counts though one governs it: the scripts an install runs, the
// links its `bin` makes, and which dependencies' own scripts run or are patched.
const OUTSIDE_LOCK_FIELDS = ["bin", "trustedDependencies", "patchedDependencies"];
const OUTSIDE_LOCK_PNPM = ["onlyBuiltDependencies", "neverBuiltDependencies", "ignoredBuiltDependencies", "patchedDependencies"];
const fieldOf = (doc, k) => JSON.stringify(doc && typeof doc === "object" && !Array.isArray(doc) && Object.hasOwn(doc, k) ? doc[k] : null);
const scriptsDiffer = (a, b) => INSTALL_SCRIPTS.some((k) => fieldOf(a.scripts, k) !== fieldOf(b.scripts, k));

/**
 * Whether a package.json's change from text `before` to `after`, where a lockfile governs it (governingLock), changes
 * what that lockfile does not record: an install script, `bin`, `trustedDependencies`, `patchedDependencies`, or
 * `pnpm`'s built-dependency lists and patches. A side that is not a string or not a JSON object is a change.
 */
export function packageOutsideLockChanged(before, after) {
  const [a, b] = [jsonObject(before), jsonObject(after)];
  if (!a || !b) return true;
  return scriptsDiffer(a, b) || OUTSIDE_LOCK_FIELDS.some((k) => fieldOf(a, k) !== fieldOf(b, k)) || OUTSIDE_LOCK_PNPM.some((k) => fieldOf(a.pnpm, k) !== fieldOf(b.pnpm, k));
}

/**
 * Whether a package.json's change from text `before` to `after`, where no lockfile governs it (governingLock), can change
 * what an install puts in place: a field an install reads (INSTALL_FIELDS, or a script it runs) differs. A side that is
 * not a string (the file added, deleted or unread), or not a JSON object, is a change. A `description` or test script
 * change alone is not.
 */
export function packageInstallChanged(before, after) {
  const [a, b] = [jsonObject(before), jsonObject(after)];
  if (!a || !b) return true;
  return INSTALL_FIELDS.some((k) => fieldOf(a, k) !== fieldOf(b, k)) || scriptsDiffer(a, b);
}

const RANGE_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

// An npm lockfile less what a release bump changes: its top-level `version`, its root's (`packages[""]`) and each
// workspace member's (a `packages` key with no node_modules segment), and a member's ranges on another member (a name
// npm links to a member: a top-level `node_modules/<name>` entry with `link: true` resolved to one). Null when it is not
// a JSON object, or its `packages` is there and not one.
function npmLockCore(text) {
  const doc = jsonObject(text);
  if (!doc || (doc.packages !== undefined && (!doc.packages || typeof doc.packages !== "object" || Array.isArray(doc.packages)))) return null;
  const { version: _version, ...rest } = doc;
  if (!doc.packages) return rest;
  const member = (key) => key !== "" && !key.split("/").includes("node_modules");
  const names = new Set();
  for (const [key, entry] of Object.entries(doc.packages)) {
    const parts = key.split("/");
    if (parts[0] !== "node_modules" || parts.filter((x) => x === "node_modules").length !== 1 || entry?.link !== true) continue;
    if (typeof entry.resolved === "string" && member(entry.resolved) && Object.hasOwn(doc.packages, entry.resolved)) names.add(parts.slice(1).join("/"));
  }
  const packages = {};
  for (const [key, entry] of Object.entries(doc.packages)) {
    if (!(key === "" || member(key)) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
      packages[key] = entry;
      continue;
    }
    const { version: _v, ...kept } = entry;
    if (key !== "") {
      for (const f of RANGE_FIELDS) {
        if (kept[f] && typeof kept[f] === "object" && !Array.isArray(kept[f])) kept[f] = Object.fromEntries(Object.entries(kept[f]).filter(([n]) => !names.has(n)));
      }
    }
    packages[key] = kept;
  }
  return { ...rest, packages };
}

/**
 * Whether lockfile `path`, which git lists as changed, changed from text `before` to `after` in what an install puts
 * in place. An npm lockfile (package-lock.json, npm-shrinkwrap.json) that differs only in its release versions and its
 * members' ranges on each other (npmLockCore) has not; one that does not parse has. Any other lockfile has (bun.lockb
 * is binary, so its decoded text could hide a change). A side that is not a string (added, deleted, unread) is a change.
 */
export function lockfileChanged(path, before, after) {
  if (!NPM_LOCKS.has(fileName(String(path))) || typeof before !== "string" || typeof after !== "string") return true;
  if (before === after) return false;
  const [a, b] = [npmLockCore(before), npmLockCore(after)];
  return !a || !b || JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * What the shell command `command` (`setup`, an explicit `install`, a package.json script) refers to in the repository
 * (shell.mjs commandRefs, `ctx` its context): {paths, guarded, scripts, unresolved}, with the manifests,
 * lockfiles and requirements files an install reads (dependencyFile) left out of `paths`.
 */
export function commandRefs(command, ctx = {}) {
  const refs = shellRefs(command, ctx);
  return { ...refs, paths: refs.paths.filter((p) => !dependencyFile(p)) };
}
/** The repository paths a shell command names (commandRefs `paths`). */
export const commandPaths = (command) => commandRefs(command).paths;

// `sudo`, `env` and the like run the command after them (simpleCommands).
const PREFIXES = new Set(["sudo", "env", "exec", "command", "nice", "time"]);

// Shell keywords, skipped to the command they introduce (`if make; then …`), and builtins, which run no executable.
const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "select", "function", "!", "{", "}", "[[", "]]"]);
const SHELL_BUILTINS = new Set([".", ":", "[", "alias", "break", "cd", "continue", "declare", "echo", "eval", "exit", "export", "false", "hash", "local", "popd", "printf", "pushd", "read", "readonly", "return", "set", "shift", "source", "test", "trap", "true", "type", "typeset", "ulimit", "umask", "unalias", "unset", "wait"]);

/**
 * The simple commands of a shell command, as {word, args}: the word each one runs and the words after it. Assignments,
 * `sudo`/`env`/`exec`-style prefixes (and their flags), keywords and redirections are skipped to it; a builtin, a word
 * with a variable, glob or `~`, and a relative path (the repository's own file) are no command word. Quotes are dropped.
 */
export function simpleCommands(command) {
  const out = [];
  for (const segment of String(command || "").split(/[;&|()`\n]+/)) {
    const words = segment.trim().split(/\s+/).map((w) => w.replace(/^['"]+|['"]+$/g, "")).filter(Boolean);
    let prefixed = false;
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      if (/^\d*[<>]/.test(w)) {
        if (/^\d*[<>]+&?$/.test(w)) i += 1;
        continue;
      }
      if (SHELL_KEYWORDS.has(w)) continue;
      if (PREFIXES.has(w)) {
        prefixed = true;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || (prefixed && w.startsWith("-"))) continue;
      if (!SHELL_BUILTINS.has(w) && !/[=$~*?{}\\]/.test(w) && (w.startsWith("/") || !w.includes("/"))) out.push({ word: w, args: words.slice(i + 1) });
      break;
    }
  }
  return out;
}

/**
 * What the `setup` command and an explicit `install` command refer to (commandRefs), together: toolchain to a fix pass
 * (outbox.mjs box.outside). {paths (every path either may run, named or guarded), named (those the commands name), scripts, unresolved}.
 */
export function setupPaths({ setup = "", install = "auto" } = {}, ctx = {}) {
  const all = [commandRefs(setup, ctx), install && install !== "auto" && install !== "none" ? commandRefs(install, ctx) : { paths: [], guarded: [], scripts: [], unresolved: [] }];
  const scripts = new Map(all.flatMap((r) => r.scripts).map((x) => [`${x.pkg}\0${x.name}`, { pkg: x.pkg, name: x.name }]));
  return { paths: [...new Set(all.flatMap((r) => [...r.paths, ...r.guarded]))], named: [...new Set(all.flatMap((r) => r.paths))], scripts: [...scripts.values()], unresolved: [...new Set(all.flatMap((r) => r.unresolved))] };
}

/**
 * Whether a change to `file` changes the guarded `path`: the path itself, anything under it (each guarded path is a
 * file and a directory), or a directory above it (a change there, a symlink made there included, moves what the path is).
 */
export const guardCovers = (path, file) => file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`);

/**
 * Each path with every symlink along it followed, as `io` (setupGuard's) reads the tree: {paths (the resolved ones,
 * beside the given), unresolved (a link out of the repository, or a chain too long)}.
 */
export async function guardLinks(paths, io) {
  const out = new Set();
  const unresolved = [];
  for (const p of paths) {
    let parts = p.split("/");
    let hops = 0;
    for (let k = 0; k < parts.length; k += 1) {
      const at = parts.slice(0, k + 1).join("/");
      const target = await io.link?.(at);
      if (typeof target !== "string") continue;
      if ((hops += 1) > 40) {
        unresolved.push(`${p} (a chain of links Pendulum cannot follow)`);
        break;
      }
      const real = posixJoin(dirOf(at), target);
      if (!real) {
        if (!target.startsWith("/")) unresolved.push(`${at} (a link out of the repository)`);
        parts = null;
        break;
      }
      parts = [...real.split("/"), ...parts.slice(k + 1)];
      k = -1;
    }
    if (parts && parts.join("/") !== p) out.add(parts.join("/"));
  }
  return { paths: [...out], unresolved };
}

/** What an .npmrc's text sets `ignore-scripts` to (its last such key, as npm reads a file): true, false, or null for none. */
const npmrcIgnoreScripts = (text) => {
  const set = typeof text === "string" ? [...text.matchAll(/^\s*ignore-scripts\s*=\s*(\S+)\s*$/gm)].at(-1) : null;
  return set ? set[1] === "true" : null;
};

/**
 * Everything the `setup` command runs from the repository, as read through `io` at one revision (the checkout for
 * doctor, a commit for the push): {named, files, scripts, unresolved}. `io`: {read(path) (text, null: none, undefined:
 * unreadable), exists(path) (a file or directory), list(name) (every path with that file name), link(path) (a symlink's
 * target, else null)}, all may be async, plus commandRefs' `env` and `roots`.
 * - `named`: the paths the command itself names (commandRefs `paths`); doctor wants each regular file among them on
 *   the protected list.
 * - `files`: what no push may change, each as a file and as a directory, and with every directory above it
 *   (guardCovers): `named`, what the command runs without naming it (`guarded`), the same for every package.json script
 *   it runs, read from its package's directory and followed through the scripts that one runs (an install's lifecycle
 *   scripts unless `.npmrc` sets `ignore-scripts=true`), `.yarnrc.yml`'s `yarnPath` and `plugins`, and each path with
 *   its symlinks followed (guardLinks), beside the path itself.
 * - `scripts`: {pkg, name}, each package.json entry it runs (`pkg` `*`: in any package.json), which no push may change.
 * - `unresolved`: what may run and cannot be named, in the command or a script it runs (`<pkg> scripts.<name>: …`).
 * - `installs`: {manager, sub, global, workspace, dirs}, each install or build of packages the command or a
 *   package.json script it runs makes with install scripts on (`scriptsOn` below: the command line, then the
 *   environment, then .npmrc). Nothing a file or another program it runs does is in it.
 */
export async function setupGuard(setup, io) {
  const ctx = { env: io.env ?? null, roots: io.roots ?? [] };
  const refs = commandRefs(setup, ctx);
  const files = new Set([...refs.paths, ...refs.guarded]);
  const unresolved = [...refs.unresolved];
  const scripts = new Map();
  // An install's lifecycle scripts run unless scripts are off: for npm and pnpm, by `ignore-scripts` in the .npmrc they
  // read, the nearest one up from the install's directory that sets it (the root's last). Yarn Berry reads no .npmrc
  // for it (its own `enableScripts` in .yarnrc.yml is not read here), so its install stays fenced.
  const scriptsOff = async (x) => {
    if (x.lifecycle !== "npm" && x.lifecycle !== "pnpm") return false;
    const parts = x.pkg === "*" ? [] : dirOf(x.pkg).split("/").filter(Boolean);
    for (let k = parts.length; k >= 0; k -= 1) {
      const set = npmrcIgnoreScripts(await io.read(`${parts.slice(0, k).map((d) => `${d}/`).join("")}.npmrc`));
      if (set !== null) return set;
    }
    return false;
  };
  // In a workspace an install runs every member's lifecycle scripts too, a member the branch adds included.
  const workspace = async (pkg) => {
    if (pkg === "*") return false;
    if (typeof (await io.read(`${dirOf(pkg)}pnpm-workspace.yaml`)) === "string") return true;
    try {
      const doc = JSON.parse((await io.read(pkg)) ?? "null");
      return !!doc?.workspaces;
    } catch {
      return false;
    }
  };
  const queue = [];
  // Each install or build of packages the command makes whose scripts are on (commandRefs `installs`). What turns them
  // off, first that speaks: the command line's `--ignore-scripts`, then (npm and pnpm) `npm_config_ignore_scripts` as
  // the command or its start environment gives it, then the `ignore-scripts` key of the .npmrc the manager reads in each
  // directory it runs in: its package's (the nearest package.json at or above), and for pnpm else its workspace root's.
  // A global install reads no repository .npmrc; an install in a directory Pendulum cannot follow reads none it can name.
  const installs = [];
  const above = async (dir, file) => {
    const parts = dir ? dir.split("/") : [];
    for (let k = parts.length; k >= 0; k -= 1) {
      const d = parts.slice(0, k).map((x) => `${x}/`).join("");
      if (await io.exists(`${d}${file}`)) return d;
    }
    return null;
  };
  const configured = async (x, dir) => {
    const own = npmrcIgnoreScripts(await io.read(`${(await above(dir, "package.json")) ?? (dir ? `${dir}/` : "")}.npmrc`));
    if (own !== null || x.manager !== "pnpm") return own === true;
    const root = await above(dir, "pnpm-workspace.yaml");
    return root !== null && npmrcIgnoreScripts(await io.read(`${root}.npmrc`)) === true;
  };
  const scriptsOn = async (x) => {
    if (x.flag) return x.flag === "on";
    if (x.env) return x.env !== "off";
    if (x.global || !x.dirs.length || (x.manager !== "npm" && x.manager !== "pnpm")) return true;
    for (const dir of x.dirs) if (!(await configured(x, dir))) return true;
    return false;
  };
  const made = async (list) => {
    for (const x of list) if (await scriptsOn(x)) installs.push({ manager: x.manager, sub: x.sub, global: x.global, workspace: x.workspace, dirs: x.dirs });
  };
  await made(refs.installs);
  for (const x of refs.scripts) {
    if (x.lifecycle && (await scriptsOff(x))) continue;
    queue.push(x);
    if (x.lifecycle && (await workspace(x.pkg))) queue.push({ pkg: "*", name: x.name });
  }
  const seen = new Set();
  while (queue.length) {
    const { pkg, name } = queue.shift();
    scripts.set(`${pkg}\0${name}`, { pkg, name });
    for (const p of pkg === "*" ? await io.list("package.json") : [pkg]) {
      if (seen.has(`${p}\0${name}`)) continue;
      seen.add(`${p}\0${name}`);
      const text = await io.read(p);
      if (text === null) continue;
      let doc;
      try {
        doc = typeof text === "string" ? JSON.parse(text) : undefined;
      } catch {
        doc = undefined;
      }
      if (!doc || typeof doc !== "object") {
        unresolved.push(`${p} (cannot be read as JSON, so the scripts setup runs from it cannot be named)`);
        continue;
      }
      const value = doc.scripts && typeof doc.scripts === "object" ? doc.scripts[name] : undefined;
      if (typeof value !== "string") continue;
      const sub = commandRefs(value, { ...ctx, cwd: dirOf(p).replace(/\/$/, ""), errexit: false });
      for (const f of [...sub.paths, ...sub.guarded]) files.add(f);
      unresolved.push(...sub.unresolved.map((u) => `${p} scripts.${name}: ${u}`));
      await made(sub.installs);
      for (const x of sub.scripts) if (!(x.lifecycle && (await scriptsOff(x)))) queue.push(x);
    }
  }
  for (const f of [...files]) {
    if (fileName(f) === ".yarnrc.yml") {
      // The yarn release it runs (`yarnPath`) and the plugins it loads (`plugins:`, a path or {path}).
      const text = await io.read(f);
      let doc = null;
      try {
        doc = typeof text === "string" ? parseYaml(text) : null;
      } catch {
        unresolved.push(`${f} (does not parse, so the yarn release and plugins it names cannot be read)`);
      }
      const named = [doc?.yarnPath, ...(Array.isArray(doc?.plugins) ? doc.plugins.map((x) => (typeof x === "string" ? x : x?.path)) : [])];
      for (const n of named) {
        if (typeof n !== "string") continue;
        const p = posixJoin(dirOf(f), n);
        if (p) files.add(p);
      }
    }
  }
  const links = await guardLinks([...files], io);
  for (const p of links.paths) files.add(p);
  unresolved.push(...links.unresolved);
  return { named: refs.paths, files: [...files], scripts: [...scripts.values()], unresolved: [...new Set(unresolved)], installs };
}
/** `dir` + `rel` as a path from the root, or null when it leaves the root or is absolute. */
const posixJoin = (dir, rel) => {
  if (rel.startsWith("/")) return null;
  const parts = [];
  for (const s of `${dir}${rel}`.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(s);
  }
  return parts.join("/") || null;
};

/**
 * The package.json `scripts` entries among `names` whose value differs between two texts of one package.json (`before`
 * and `after`; null: no file there). A side that could not be read (undefined), or is not a JSON object while the
 * texts differ, changes every name.
 */
export function scriptsChanged(before, after, names) {
  if (!names.length || (before !== undefined && before === after)) return [];
  const read = (text) => {
    if (text === null) return {};
    if (typeof text !== "string") return null;
    try {
      const doc = JSON.parse(text);
      return doc && typeof doc === "object" && !Array.isArray(doc) ? doc : null;
    } catch {
      return null;
    }
  };
  const [a, b] = [read(before), read(after)];
  if (!a || !b) return [...names];
  const entry = (doc, n) => (doc.scripts && typeof doc.scripts === "object" && Object.hasOwn(doc.scripts, n) ? JSON.stringify(doc.scripts[n]) : undefined);
  return names.filter((n) => entry(a, n) !== entry(b, n));
}
/** The setup files no entry of the protected list covers (protectedTouched): doctor FAILs on any, setup adds them. */
export const unprotectedFiles = (files, protectedList) => files.filter((f) => !protectedTouched([f], protectedList).length);

// A workspace's lockfile sits at its root, not beside a member's manifest. Each declaration file, the lockfiles at its
// root it brings and the member manifest name; the members are the ones the declaration itself lists.
const WORKSPACE_KINDS = [
  { file: "pnpm-workspace.yaml", locks: ["pnpm-lock.yaml"], manifest: "package.json", read: (t) => boundedYaml(t).doc?.packages ?? null },
  {
    file: "package.json",
    locks: ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"],
    manifest: "package.json",
    read: (t) => {
      const w = JSON.parse(t)?.workspaces;
      return Array.isArray(w) ? w : (w?.packages ?? null);
    },
  },
  { file: "pyproject.toml", locks: ["uv.lock"], manifest: "pyproject.toml", read: (t) => parseToml(bounded(t).text)?.tool?.uv?.workspace ?? null, toml: true },
  { file: "Cargo.toml", locks: ["Cargo.lock"], manifest: "Cargo.toml", read: (t) => parseToml(bounded(t).text)?.workspace ?? null, toml: true },
];
/** The declaration files a workspace root may hold (workspaceDeclarations reads them). */
export const WORKSPACE_FILES = [...new Set(WORKSPACE_KINDS.map((k) => k.file))];
const WORKSPACE_LOCKS = new Set(WORKSPACE_KINDS.flatMap((k) => k.locks));

/** The directories (`""` the root, else ending in `/`) of the workspace lockfiles among `paths`: where a declaration would sit. */
export const workspaceLockDirs = (paths) => [...new Set(paths.map((p) => String(p).replace(/^\.\//, "")).filter((p) => WORKSPACE_LOCKS.has(fileName(p))).map(dirOf))];

const strings = (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null);

/**
 * The workspaces declared in directory `dir` (`""` or ending in `/`), from `files` (declaration file name to its text, or
 * null when absent): pnpm-workspace.yaml `packages`, package.json `workspaces` (a list, or `{packages}`), pyproject.toml
 * `[tool.uv.workspace]` `members`/`exclude`, Cargo.toml `[workspace]` `members`/`exclude`. A `!` pattern in a JS list
 * excludes. Each is {dir, locks, manifest, members, exclude}. A declaration that does not parse, a YAML or TOML one past
 * the bounds (DECLARATION_MAX), or one whose lists are not lists of strings, declares nothing.
 */
export function workspaceDeclarations(dir, files = {}) {
  const out = [];
  for (const k of WORKSPACE_KINDS) {
    const text = files[k.file];
    if (typeof text !== "string") continue;
    let decl;
    try {
      decl = k.read(text);
    } catch {
      continue;
    }
    let members;
    let exclude;
    if (k.toml) {
      members = strings(decl?.members);
      exclude = decl?.exclude === undefined ? [] : strings(decl.exclude);
    } else {
      const all = strings(decl);
      members = all?.filter((g) => !g.startsWith("!"));
      exclude = all?.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
    }
    if (members?.length && exclude) out.push({ dir, locks: k.locks, manifest: k.manifest, members, exclude });
  }
  return out;
}

// One path segment against one glob segment: `*` any run of characters, `?` one; everything else literal. A two-pointer
// wildcard match that only ever resumes from the latest `*`: O(glob × segment) at worst, never exponential, since member
// globs come from a file a worker can write.
function segmentMatch(glob, seg) {
  let g = 0, s = 0, star = -1, mark = 0;
  while (s < seg.length) {
    if (g < glob.length && (glob[g] === "?" || (glob[g] !== "*" && glob[g] === seg[s]))) { g++; s++; }
    else if (g < glob.length && glob[g] === "*") { star = g++; mark = s; }
    else if (star >= 0) { g = star + 1; s = ++mark; }
    else return false;
  }
  while (g < glob.length && glob[g] === "*") g++;
  return g === glob.length;
}
// A glob relative to the workspace root against a directory relative to it: `**` any number of segments. A pattern
// that leaves the root (`..`, absolute) matches nothing.
function globMatch(glob, rel) {
  const g = glob.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!g || g.startsWith("/")) return false;
  const gs = g.split("/");
  if (gs.some((x) => x === ".." || x === "" || x === ".")) return false;
  const ps = rel.split("/");
  // Memoised over (glob segment, path segment): each pair is decided once, so repeated `**` stays polynomial.
  const seen = new Map();
  const at = (a, b) => {
    const key = a * (ps.length + 1) + b;
    const hit = seen.get(key);
    if (hit !== undefined) return hit;
    let r;
    if (a === gs.length) r = b === ps.length;
    else if (gs[a] === "**") r = at(a + 1, b) || (b < ps.length && at(a, b + 1));
    else r = b < ps.length && segmentMatch(gs[a], ps[b]) && at(a + 1, b + 1);
    seen.set(key, r);
    return r;
  };
  return at(0, 0);
}

/** Whether `path` is a member manifest of workspace `w` (workspaceDeclarations): its manifest name, in a member directory below the root, not excluded. */
export function workspaceMember(w, path) {
  const p = String(path).replace(/^\.\//, "");
  if (fileName(p) !== w.manifest || !p.startsWith(w.dir)) return false;
  const rel = dirOf(p.slice(w.dir.length)).replace(/\/$/, "");
  return !!rel && w.members.some((g) => globMatch(g, rel)) && !w.exclude.some((g) => globMatch(g, rel));
}

// pnpm-workspace.yaml and the TOML workspace declarations are read from files a worker can write: bounded before the
// parser sees them (bounded), so its cost stays small and its recursion shallow (a line per nesting level at most, a
// bracketed collection a few levels deep). Past a bound the text throws: a declaration then declares nothing, a
// pnpm-workspace.yaml change is toolchain. package.json goes to JSON.parse, linear and not recursive, unbounded.
const SETTINGS_FILE = "pnpm-workspace.yaml";
const DECLARATION_MAX = { bytes: 64 * 1024, lines: 1000, line: 1024, depth: 32 };
function bounded(text) {
  const t = String(text).replace(/\r\n?/g, "\n");
  if (t.length > DECLARATION_MAX.bytes) throw new Error("too large");
  const lines = t.split("\n");
  if (lines.length > DECLARATION_MAX.lines || lines.some((l) => l.length > DECLARATION_MAX.line)) throw new Error("too many or too long lines");
  // Every bracket counts, quoted or not: an over-count only refuses.
  let depth = 0;
  for (const c of t) {
    if (c === "[" || c === "{") depth += 1;
    else if (c === "]" || c === "}") depth = Math.max(0, depth - 1);
    if (depth > DECLARATION_MAX.depth) throw new Error("collections nested too deep");
  }
  return { text: t, lines };
}
function boundedYaml(text) {
  const { text: t, lines } = bounded(text);
  return { doc: parseYaml(t, { aliases: false }), lines };
}
// The lines outside the top-level `packages` entry (its key line at column 0 and every line up to the next line at
// column 0 that is not blank, a comment or a list item), blank lines and column-0 comments dropped.
function outsidePackages(lines) {
  const out = [];
  let inPackages = false;
  for (const l of lines) {
    if (l === "" || l[0] === "#") continue;
    if (l[0] !== " " && l !== "-" && !l.startsWith("- ")) inPackages = l.startsWith("packages:") && (l.length === 9 || l[9] === " ");
    if (!inPackages) out.push(l);
  }
  return out.join("\n");
}
const plainMapping = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Whether a change to a pnpm-workspace.yaml from `before` to `after` (its texts; null when absent) touches only the
 * `packages` list: both parse, as mappings at column 0, `packages` a list of strings or absent after it, and every other
 * entry the same, parsed and as written (a new file holds `packages` only). A deleted file, a parse failure, a file past
 * the bounds, or any other key added, removed or changed is not: the change is toolchain (fixScopeRefused).
 */
export function membershipOnly(before, after) {
  if (typeof after !== "string" || (before !== null && typeof before !== "string")) return false;
  try {
    const was = before === null ? { doc: null, lines: [] } : boundedYaml(before);
    const now = boundedYaml(after);
    const a = was.doc ?? {};
    const b = now.doc ?? {};
    if (!plainMapping(a) || !plainMapping(b)) return false;
    if (b.packages != null && !strings(b.packages)) return false;
    const rest = (m) => JSON.stringify(Object.entries(m).filter(([k]) => k !== "packages"));
    return rest(a) === rest(b) && outsidePackages(was.lines) === outsidePackages(now.lines);
  } catch {
    return false;
  }
}
/** Whether `path` is a pnpm-workspace.yaml, toolchain unless its change touches only `packages` (membershipOnly). */
export const settingsFile = (path) => fileName(String(path)) === SETTINGS_FILE;

/**
 * The toolchain files (toolchainFile) a fix pass changed that its scope does not reach; outbox.mjs fences the pass with
 * it. In scope: a file the branch had changed before the fix passes began (`prior`), a path in `scoped` (the files the
 * plan comment records before the first fix pass, and the files of the review
 * comments the pass answers, GitHub's `path`: never a path someone's or the model's prose names), and a lockfile beside
 * one of its own manifests (LOCK_PAIRS) that is in scope: changed before, scoped, or changed by this pass too (a manifest is not toolchain, so a pass adding a
 * dependency may change it, and its lockfile follows). A workspace's root lockfile (`workspaces`, from
 * workspaceDeclarations) is in scope when one of its member manifests is changed before or by this pass. A lockfile
 * changed without its manifest or a member manifest in scope is refused. `extra` (the files the repository's `setup`
 * and `install` commands name, setupPaths) counts as toolchain too, and with `unknown` (what those commands may run that
 * Pendulum cannot name, commandRefs `unresolved`) every file does: any one may be what they run. A pnpm-workspace.yaml in
 * `membership` (its change touches only the `packages` list, membershipOnly) is not. `paths`: the repository's
 * `toolchain_paths` setting (toolchainFile). Everything else a fix pass may change as before.
 */
export function fixScopeRefused(changed, { prior = [], scoped = [], extra = [], named: commandNamed = extra, unknown = [], workspaces = [], membership = [], paths = [] } = {}) {
  const clean = (p) => String(p).replace(/^\.\//, "");
  const before = new Set(prior.map(clean));
  const setupPaths = new Set([...extra].map(clean));
  const inScope = new Set(scoped.map(clean));
  const named = (p) => inScope.has(p);
  const now = new Set(changed.map(clean));
  const manifestIn = (p) => (Object.hasOwn(LOCK_PAIRS, fileName(p)) ? LOCK_PAIRS[fileName(p)] : []).some((m) => [before, now].some((s) => s.has(`${dirOf(p)}${m}`)) || named(`${dirOf(p)}${m}`));
  const memberIn = (p) => workspaces.some((w) => w.dir === dirOf(p) && w.locks.includes(fileName(p)) && [before, now].some((s) => [...s].some((m) => workspaceMember(w, m))));
  const members = new Set(membership.map(clean));
  // Membership alone stays a fix pass's to change though a package manager setup runs reads the file; not when the
  // setup command names the file itself.
  const namedBySetup = new Set([...commandNamed].map(clean));
  const membersOnly = (p) => settingsFile(p) && members.has(p) && !namedBySetup.has(p);
  return [...now].filter((p) => (toolchainFile(p, paths) || setupPaths.has(p) || unknown.length > 0) && !before.has(p) && !named(p) && !manifestIn(p) && !memberIn(p) && !membersOnly(p));
}

/**
 * Whether the fence check (fence-check.mjs) may be asked about `entry`, one of fixScopeRefused's (or a package.json
 * script entry, `<path> scripts.<name>`), so that a confident "part of the fix" lets it go: any toolchain file the plan
 * and the answered comments leave out (a lockfile, a version pin, CI or package-manager configuration), with the
 * maintainers' decisions and the red's lead lines as the check's data. Never a script entry, a protected path, what
 * either command names or runs (`extra`, each with what is under and above it: guardCovers), what the setup guard
 * covers (`guarded`, setupGuard `files`), nor anything while either command may run a file Pendulum cannot name
 * (`unknown`): those stay refused as the fence found them, and only the plan's file list (plan.json's `files`) lets them in.
 */
export function fenceDecidable(entry, { extra = [], unknown = [], protectedList = [], guarded = [], paths = [] } = {}) {
  const p = String(entry).replace(/^\.\//, "");
  if (unknown.length || / scripts\./.test(p) || !toolchainFile(p, paths)) return false;
  if (protectedTouched([p], protectedList).length) return false;
  return ![...extra, ...guarded].some((g) => guardCovers(String(g).replace(/^\.\//, ""), p));
}

/**
 * The Blocked reason (and the push refusal) for toolchain files a fix pass changed outside its scope. `unknown`: what
 * the setup or install command may run that Pendulum cannot name (fixScopeRefused), said once, with its fix. `judged`:
 * what the fence check said of the files it was asked about (`<path>: <why>`, outbox.mjs box.fenceVerdict). `checks`:
 * whether a fence check can judge (a decider is on). The way to allow it works on the owner's first answer either way:
 * the plan's file list (plan.json's `files`) always lets a file in; with a decider, so does a maintainer's comment the fence check reads
 * (fenceDecidable's files only); with none, no comment can, and the reason says so. `notOwn`: those of `all` refused
 * because the pass, on a red outside the change, may change only the Objective's own files (outbox.mjs box.fence `ownOnly`).
 */
export const fixScopeReason = (all, unknown = [], judged = [], { checks = false, notOwn = [] } = {}) => {
  const list = (f) => `${f.slice(0, 5).join(", ")}${f.length > 5 ? ` and ${f.length - 5} more` : ""}`;
  // A pass on a red outside the change (#1223, outbox.mjs box.fence `ownOnly`): the files that are not the Objective's own.
  const own = notOwn.length ? `a fix pass for a red that triage read as in files this change does not touch changed ${list(notOwn)}, which neither the branch's change nor the plan's files include; Pendulum does not change files outside the Objective for a red it did not cause: fix it on the default branch, or list them in the plan's files (an item's \`files\` in plan.json) and resume` : "";
  const files = all.filter((f) => !notOwn.includes(f));
  if (!files.length) return own;
  const named = list(files);
  const listed = `answer in a maintainer comment that the plan must list ${named} in its files (an item's \`files\` in plan.json), and resume: the next work stage's plan lists them, which puts them in the fix passes' scope`;
  const allow = checks
    ? `to allow it, ${listed}; or, for a file setup and install neither name nor run, say in a maintainer comment why the fix needs that change and resume: the next fix pass's fence check reads the maintainers' comments`
    : `no decision model can judge such a change here (decision_route off, or no ${HOSTED.map((h) => h.label).join(" or ")} key), so no comment lets it go by itself; to allow it, ${listed}`;
  return `${own ? `${own}; and ` : ""}a fix pass changed ${named} (toolchain, lockfile or CI configuration), which neither the plan's files nor the review comments it answers list${judged.length ? `; the fence check: ${judged.slice(0, 3).join("; ")}${judged.length > 3 ? `; and ${judged.length - 3} more` : ""}` : ""}; ${allow}${unknown.length ? `. The setup or install command runs ${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ` and ${unknown.length - 3} more` : ""}, which Pendulum cannot resolve to repository files, so every file counts as one it may run; name each file literally in the command, or move the command into a script file` : ""}`;
};

/**
 * The Blocked reason for a push GitHub refused because it would create or update a workflow file, which a token
 * without the Workflows permission (the Pendulum App) may not do. `own`: the workflow files the branch itself changed.
 * They are a person's commit on the branch (a hand-over applied onto it, #1451): `.github/` is protected, so no stage's
 * change to one gets this far. The push carried a merge of `defaultBranch` over it, a person's to push. `unsure`: where
 * GitHub's message is, when the token's permissions are unknown (a local token). Fixed text: GitHub's own message goes
 * to the job log only.
 */
export const workflowScopeReason = ({ branch, own = [], defaultBranch = "main", unsure = "" }) => {
  const list = (p) => `${p.slice(0, 3).join(", ")}${p.length > 3 ? ` and ${p.length - 3} more` : ""}`;
  const likely = unsure ? `. That is the likely cause: Pendulum cannot read this token's permissions, and GitHub's own message is in ${unsure}` : "";
  return `push rejected (workflow scope): GitHub refused ${branch}, which carries a person's change to ${list(own)}: Pendulum's token may not push a commit that creates or updates a workflow file, its merge of ${defaultBranch} into that branch included. Fix by merging \`origin/${defaultBranch}\` into \`${branch}\` and pushing it yourself, or with Update branch on the pull request's page, then resume${likely}`;
};

/**
 * Whether GitHub's refusal of a push of refs/heads/`branch` is for a workflow file the token may not write: git's
 * porcelain line for the ref (among `out`, the push's output lines) has the status `[remote rejected]`, the branch
 * itself changes workflow files (`own`, git's merge-base diff names under .github/workflows/ that still differ from the
 * default branch; a branch only behind a default branch that changed one has none), and the token's permissions are
 * not known to include `workflows: write` (`permissions`, the minted token's, null when unknown: a token handed over,
 * a person's). GitHub's reason on the line is never read; anything else is the plain push refusal.
 */
export const workflowScopeRefused = ({ out = [], branch, own = [], permissions = null }) =>
  own.length > 0 &&
  permissions?.workflows !== "write" &&
  out.some((l) => {
    const [flag, refs, rest = ""] = String(l).split("\t");
    return flag === "!" && !!refs?.endsWith(`:refs/heads/${branch}`) && rest.split(" (")[0].trim() === "[remote rejected]";
  });

/** The reasons git itself gives on a refused ref's porcelain line; anything else on it is the remote's text. */
const GIT_REASONS = ["non-fast-forward", "fetch first", "stale info", "already exists"];

/**
 * The Blocked reason for any other push GitHub or git refused: fixed text and codes only. `out`: the push's porcelain and
 * stderr lines, read only for git's own status word (`[rejected]`, `[remote rejected]`, `[remote failure]`) and git's
 * own reasons; GitHub's text (the remote's URL, `remote:` lines, ruleset or push-protection messages) stays in the log the
 * outbox wrote it to (`where`: inputs.mjs logName).
 */
export const pushRefusal = ({ branch, out = [], code = 1, where = "the job log" }) => {
  const line = out.find((l) => l.startsWith("!\t")) || "";
  const status = /\[(remote rejected|remote failure|rejected)\]/.exec(line)?.[1] || "";
  const why = status === "rejected" ? GIT_REASONS.find((r) => line.includes(`(${r})`)) || "" : "";
  const kind = [status, why === "stale info" ? "GitHub's head moved since Pendulum read it" : why].filter(Boolean).join(", ");
  return `push rejected: GitHub refused refs/heads/${branch} (${kind ? `${kind}, ` : ""}exit ${code}); its message is in ${where}`;
};

/** git's own status fields on a refused ref that say the remote ref is not the head the push was leased on or built from. */
const MOVED_STATUS = ["stale info", "non-fast-forward", "fetch first"].map((r) => `[rejected] (${r})`);

/**
 * Whether git refused the push of `branch` saying its remote ref is not the head the push was leased on or built from:
 * git's porcelain line for the ref (`out`: the push's lines) with its flag `!` and git's own `[rejected]` status with one
 * of the reasons above, never the remote's `[remote rejected]` or `[remote failure]`.
 */
export const movedStatus = ({ out = [], branch }) =>
  out.some((l) => {
    const [flag, refs, rest = ""] = String(l).split("\t");
    return flag === "!" && !!refs?.endsWith(`:refs/heads/${branch}`) && MOVED_STATUS.includes(rest.trim());
  });

/**
 * Whether a refused push of `branch` was refused only because the branch moved on GitHub to a head Pendulum did not
 * write (#1348): a person's push during the stage, which the stage takes as the branch's newest state rather than Block
 * on. git's status says so (movedStatus), GitHub's head now as ls-remote reads it (`now`: serverHead's commit id, ""
 * when the branch is gone) is neither the head the push was leased on (`expected`, "" for a new branch) nor one this
 * stage pushed (`written`).
 */
export const branchMoved = ({ out = [], branch, expected = "", now = "", written = [] }) => !!now && now !== expected && !written.includes(now) && movedStatus({ out, branch });

/** Where a take (#1348) keeps on GitHub the head Pendulum tried to push, `sha`, when commits of it could not be carried. */
export const droppedRef = (branch, sha) => `refs/pendulum-dropped/${branch}/${sha}`;

/** Where an Objective's clone keeps `branch`'s unpushed work, one ref a restart (unpushedRef). */
export const unpushedRefs = (branch) => `refs/pendulum-unpushed/${branch}`;

/**
 * #1595: where an Objective's clone keeps work that is on no branch on GitHub (outbox.mjs keepUnpushed): a new branch
 * whose conflict with the default branch stopped its stage before its first push. `restart`: the newest restart
 * record's time (reconcile.mjs restartedAt), so work from before a restart is never where a stage starts.
 */
export const unpushedRef = (branch, restart = null) => `${unpushedRefs(branch)}/${String(restart ?? "").replace(/[^0-9A-Za-z]/g, "") || "first"}`;

/** The PR label the App applies after validation is green; `pull_request(labeled)` on it fires the review job. */
export const REVIEW_LABEL = "pendulum:review-trigger";

/**
 * The label a maintainer applies to an Objective's issue or PR to hold its ready PR out of the merge queue (#1194): while
 * it is on, no pass enqueues or merges the PR and one in the queue is taken out; everything else goes on.
 */
export const HOLD_LABEL = "pendulum:merge-hold";

// ----------------------------------------------------------------- dispatch

const PRIORITY = { P0: 0, P1: 1, P2: 2 };

/** 0 for P0, 1 for P1, 2 for P2, 3 for no priority label. */
export function priorityOf(issue) {
  const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
  let best = 3;
  for (const n of names) if (n in PRIORITY && PRIORITY[n] < best) best = PRIORITY[n];
  return best;
}

/** GitHub ignores case in both parts of owner/name. An absent name never identifies a repository. */
export const sameRepo = (a, b) => typeof a === "string" && !!a && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/** A dependency without a repository belongs to the issue's own repository. */
export const blockerHere = (b, here) => !b.repo || sameRepo(b.repo, here);

/** The `owner/name` of an issue as GitHub's REST API gives it (its `repository.full_name`, else its `repository_url`), or null. */
export const issueRepo = (i) => i?.repository?.full_name ?? /\/repos\/([^/]+\/[^/]+)$/.exec(String(i?.repository_url ?? ""))?.[1] ?? null;

/** The `repository_dispatch` event type that wakes a repository's dispatcher for one Objective (`client_payload.issue`, #1502). */
export const WAKE_EVENT = "pendulum-wake";

/**
 * The Objectives in other repositories a closed issue of `here` (`owner/name`) still blocks, from GitHub's
 * `dependencies/blocking` list (`items`, its issue objects): each open one with `objectiveLabel` whose repository is
 * not `here` (case ignored), as `{repo, issue}`. A same-repository one needs no wake: the close's own event ticks it.
 */
export const crossWakes = (items, { here, objectiveLabel }) =>
  (items || [])
    .filter((i) => i?.state === "open" && (i.labels || []).some((l) => (typeof l === "string" ? l : l?.name) === objectiveLabel))
    .map((i) => ({ repo: issueRepo(i), issue: i.number }))
    .filter((w) => w.repo && Number.isSafeInteger(w.issue) && !sameRepo(w.repo, here));

/**
 * A blocking issue's name (#1007): `#n` in the Objective's own repository (`here`, `owner/name`), else `owner/name#n`,
 * since GitHub's issue dependencies cross repositories. `b`: {number, repo}, `repo` the blocker's `owner/name`
 * (issueRepo), null when unknown, which is read as `here`. GitHub's names ignore case, and so does this comparison.
 */
export const blockerName = (b, here) => (blockerHere(b, here) ? `#${b.number}` : `${b.repo}#${b.number}`);

/**
 * Whether the listing's GitHub dependency summary (`issue_dependencies_summary`) says an issue has no blocker at all:
 * `total_blocked_by` 0 (#895, #1157). Only that is read from it. Its `blocked_by`, the open ones, is counted a moment
 * after a dependency is added (0 while `total_blocked_by` is already 1), so any blocker is decided from the relations
 * themselves, each with its state (openBlockersOf), which count one as soon as it is added.
 */
export const noBlockersCounted = (issue) => issue?.issue_dependencies_summary?.total_blocked_by === 0;

/** A counted dependency absent from the list may be private. Even a closed one counts until we can read it. */
export const unseenBlockers = (total, relations) => Number.isInteger(total) ? Math.max(0, total - relations.length) : 0;

/**
 * The open issues that block `issue` (#895), from GitHub's issue dependencies only: its read relations (`blockedBy`:
 * each {number, state, repo}), plus, never fewer than its listing's summary counts (`total_blocked_by`), one open
 * blocker for each counted relation not among them (`unseen`): relations not read at all, or a list that left one out
 * (a blocker the token may not see). The summary's own open count lags a just-added dependency (#1157), so it is never
 * read. A summary counting no blocker at all, or none, adds none. The body's text never blocks. Relations that could
 * not be read are the caller's `relationsUnread` (selectReady): unknown, never none. `{count, names, unseen, children}`:
 * `names` the read open ones, each as blockerName gives it for `here` (the Objective's `owner/name`); `children` its
 * open sub-issues (openChildrenOf), which hold its start as a blocker does.
 */
export function openBlockersOf(issue, here = null) {
  const total = issue.issue_dependencies_summary?.total_blocked_by;
  const read = issue.blockedBy ?? [];
  const names = read.filter((r) => r.state === "open").map((r) => blockerName(r, here));
  const unseen = unseenBlockers(total, read);
  // A parent whose next stage compares its list with its goal (project.mjs projectHolds) starts before its sub-issues.
  const children = issue.compares ? 0 : openChildrenOf(issue).open;
  return { count: names.length + unseen + children, names, unseen, children };
}

/**
 * An issue's GitHub sub-issues as its listing counts them (`sub_issues_summary`): `{open, total}`. An Objective with
 * sub-issues is the parent of a project (project.mjs): its acceptance is what the whole must do, its sub-issues deliver
 * it, and it starts, to prove the whole, once none is open. A listing with no summary has none.
 */
export function openChildrenOf(issue) {
  const s = issue?.sub_issues_summary;
  const total = Number.isInteger(s?.total) ? s.total : 0;
  return { open: Math.max(0, total - (Number.isInteger(s?.completed) ? s.completed : 0)), total };
}

/** What an Objective waits on beside the blockers it names (openBlockersOf), each as a phrase: those not read, and its open sub-issues. */
export const waitsBeside = (open) => [open.unseen ? `${open.unseen} issue${open.unseen === 1 ? "" : "s"} whose state was not read` : "", open.children ? `${open.children} open sub-issue${open.children === 1 ? "" : "s"}` : ""].filter(Boolean);

/**
 * Why GitHub refused a `dependencies/blocked_by` read, and the fix, from its status (`{status, rateLimited}`, the
 * error rest() throws): 404 or 410, the host has no issue dependencies; a 403 that is no rate limit, the token may not
 * read them. Both last until someone fixes them, and since only GitHub's dependencies order Objectives, no Objective
 * starts meanwhile. Null for any other answer (a rate limit, a 5xx): no such cause.
 */
export function dependenciesRefused(e) {
  if (!e || e.rateLimited) return null;
  if (e.status === 404 || e.status === 410)
    return { cause: `GitHub's issue dependencies are unavailable on this host (HTTP ${e.status})`, fix: "only they order Objectives, so none starts until they are: run Pendulum on a GitHub host that has issue dependencies (github.com, or a GitHub Enterprise Server release with them)" };
  if (e.status === 403) return { cause: "Pendulum's token may not read issue dependencies (HTTP 403)", fix: "give the GitHub App (or local mode's token) Issues read permission on this repository and accept it on the installation" };
  return null;
}

/**
 * What one issue's blocked_by read gives selectReady: `{blockedBy}` from GitHub's relations (`relations`), or
 * `{relationsUnread: {why, next}}` when the read threw `error`: a rate limit is this tick's (`next`: the next tick reads
 * again); a refusal (dependenciesRefused) lasts, so its `why` names the cause and the fix. Null for any other error:
 * the caller throws it.
 */
export function relationFacts({ relations = null, error = null }) {
  if (!error && Array.isArray(relations)) return { blockedBy: relations };
  if (error?.rateLimited) return { relationsUnread: { why: "rate limited", next: true } };
  const refused = dependenciesRefused(error);
  return refused ? { relationsUnread: { why: `${refused.cause}; ${refused.fix}`, next: false } } : null;
}

/** The states that keep an issue out of the ready list. */
export const NOT_READY_STATUSES = new Set(["Running", "Blocked", "Question", "In review", "Done"]);
/** The label Pendulum puts on an Objective it is working. */
export const RUNNING_LABEL = "pendulum:running";
export const STATE_LABELS = {
  [RUNNING_LABEL]: "Running",
  "pendulum:blocked": "Blocked",
  "pendulum:question": "Question",
  "pendulum:in-review": "In review",
  "pendulum:waiting": "Waiting",
};

/**
 * The Done pass's work (dispatch.mjs): each recently closed Objective this process tends (its backend's `tends`) whose
 * finish is due by its records (`ran[number]`: `{ran, finished}`, whether a stage of it left an exit record and
 * whether its newest one is `finished`: reconcile's finish for a closed issue), or whose projection still shows it (a
 * state label on it, a card not in Done, its name matched in any case as moveCard matches it, #1526: the projection clearing up after itself), with the state labels it removes
 * and `due`, whether its finish card is. A local loop tends only the Objectives it routes: another route's are that
 * route's to tidy (#2668).
 */
export function doneTidies(closed, { cards = {}, project = false, tends = () => true, ran = {} } = {}) {
  const out = [];
  for (const issue of closed) {
    if (!tends(issue)) continue;
    const labels = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter((n) => STATE_LABELS[n]);
    const card = project ? (cards[issue.number] ?? null) : null;
    const due = !!ran[issue.number]?.ran && !ran[issue.number].finished;
    if (!due && !labels.length && (!card || String(card).toLowerCase() === "done")) continue;
    out.push({ number: issue.number, labels, due });
  }
  return out;
}

/** How far back the Done pass lists closed Objectives (dispatch.mjs, github.mjs recentlyClosedByLabel), in hours. */
export const DONE_WINDOW_HOURS = 48;

/**
 * The board's closed cards (github.mjs boardRead `closed`: the cards of closed issues not in Done) a tick moves to Done,
 * whatever labels the issue carries now and whoever closed it: a person who took the Objective label off and closed it
 * left its card where the stop put it, and no pass that reads Objectives sees it again. Each as `{number, itemId,
 * labels}`, `labels` the state labels left on it, which come off with the move. Only this repository's issues (`repo`,
 * `owner/name`): a board may hold another's. One still carrying `objectiveLabel` and closed within the Done window
 * (DONE_WINDOW_HOURS before `now`, ms) is the Done pass's, which moves its card with its finish (doneTidies).
 */
export function closedCardTidies(closed, { repo, objectiveLabel, now }) {
  const out = [];
  for (const c of closed || []) {
    if (!sameRepo(c.repo, repo)) continue;
    const labels = c.labels || [];
    if (labels.includes(objectiveLabel) && !(now - Date.parse(c.closedAt) >= DONE_WINDOW_HOURS * 3600_000)) continue;
    out.push({ number: c.number, itemId: c.itemId, labels: labels.filter((n) => STATE_LABELS[n]) });
  }
  return out;
}

/**
 * The record a Done pass acting under a person's login leaves before it removes `labels`, so the scorer
 * (bench/lib/objective.mjs doneRecords) counts those removals as Pendulum's, not that person's: a line of the
 * Objective's finish card that names the close it tidies after (`closed`), or with no card to hold it a comment of its
 * own (marker `done`, doneRecord).
 */
export const doneLine = (issue, { closed, labels }) => `${marker(issue, "done").replace(/ -->$/, "")} ${markerJson({ closed, removed: labels })} -->`;
/** The Done lines (doneLine) in finish card `body`, in order, each `{line, closed, removed}`. */
export const doneLines = (body, issue) =>
  [...String(body ?? "").matchAll(new RegExp(`^<!-- pendulum:${Number(issue)}:done (\\{[^>\\n]*\\}) -->`, "gm"))].map((m) => ({ line: m[0], ...parsedObject(m[1]) })).filter((r) => typeof r.closed === "string" && Array.isArray(r.removed));
export const doneRecord = (labels) => `Pendulum: this Objective is closed, so its state label is cleared and its card moves to Done.\nremoved: ${labels.join(" ")}`;

/** The `code` of a pick skipped for want of room to start it: max_concurrent's or a local loop's machine's (dispatch.mjs roomHold). */
export const NO_ROOM = "no-room";
/** The `code` of a selectReady skip daily_usd made: the queued work it held starts when the UTC day turns. */
export const DAILY_CAP = "daily-cap";
/**
 * The `code` of a selectReady skip that decided nothing of the Objective's readiness: its blocked-by relations or a
 * blocker's state unread, a backoff (`deferred`) or the caller's own hold (`held`). Whether daily_usd holds it is
 * unknown this tick, so its hold note (cap-hold.mjs) is left as it is.
 */
export const UNDECIDED = "undecided";
/**
 * When the dispatcher wakes for the queued work daily_usd held back (selectReady's skips of code DAILY_CAP): the next
 * UTC midnight after `now` (ms). Null when it held none back, or when today's spend could not be read (`usageError`:
 * that hold is a retry, not the day's cap).
 */
export const dailyCapWake = (skipped, { usageError = null, now }) => (!usageError && (skipped || []).some((x) => x?.code === DAILY_CAP) ? nextUtcMidnight(now) : null);

/** States a person has to end: what such an Objective waits for gains nothing by starting sooner. */
const STOPPED = new Set(["Blocked", "Question", "Done"]);

/**
 * What each of `issues` starts by (stageOrder), a Map by number of `{priority, waitedFor, underWay}`. `priority` (#1651):
 * the highest of its own and of the Objectives among them that wait for it, directly or through others: blocked by it
 * (`blockedBy`, open, in this `repo`), or waiting for its PR in the merge order (`waits`, {number: the number it waits
 * for}). One in STOPPED lends nothing. `waitedFor`: one of those waits for it. `underWay`: it has an open PR of its own
 * (`openPrs`, {number: the PR's number}) or its stage is paused (`paused`, numbers). `compares`: a project's parent whose
 * next stage is its compare (project.mjs projectHolds); its sub-issues held for that (`comparing`, the parent) wait for it.
 */
export function startRanks({ issues, repo = null, statuses = {}, waits = {}, openPrs = {}, paused = [] }) {
  const ranks = new Map(issues.map((i) => [i.number, { priority: priorityOf(i), waitedFor: false, underWay: Object.hasOwn(openPrs, i.number) || paused.includes(i.number), compares: !!i.compares }]));
  const edges = issues
    .filter((i) => !STOPPED.has(statuses[i.number]))
    .flatMap((i) => [...(i.blockedBy ?? []).filter((b) => b.state === "open" && blockerHere(b, repo)).map((b) => b.number), waits[i.number], i.comparing?.number].filter((n) => ranks.has(n)).map((n) => [ranks.get(i.number), ranks.get(n)]));
  for (const [, on] of edges) on.waitedFor = true;
  // Until nothing moves: a priority only ever rises, so a cycle ends too.
  for (let moved = true; moved; ) {
    moved = false;
    for (const [waiter, on] of edges) {
      if (waiter.priority >= on.priority) continue;
      on.priority = waiter.priority;
      moved = true;
    }
  }
  return ranks;
}

/** The kinds of stage that take a slot: the nearer to merged, the sooner. Each but new `work` has its Objective under way. */
const STAGE_KINDS = ["resume", "rebase", "review", "work"];

/**
 * Who starts first, wherever starts compete (`max_concurrent`'s room, a machine's slots): `stages`, each `{issue, kind,
 * priority, waitedFor?, underWay?, compares?, since?}` (startRanks, STAGE_KINDS), in order. A P0 goes first, whatever it needs;
 * then work under way before work that has not started, whatever their priorities, since every wait brings an open PR
 * more conflicts. Work under way goes by priority, then those another Objective waits for, then by kind, then by
 * `since`, when it became due; new work by priority, then a project's compare, which holds its sub-issues. Those equal in all keep the order they came in.
 */
export function stageOrder(stages) {
  const place = ({ kind, priority, waitedFor, underWay, compares }) => {
    const begun = underWay || kind !== "work";
    return [priority === 0 ? 0 : 1, begun ? 0 : 1, priority, (begun ? waitedFor : compares) ? 0 : 1, STAGE_KINDS.indexOf(kind)];
  };
  const placed = stages.map((stage) => ({ stage, at: place(stage) }));
  const compare = (a, b) => a.at.map((x, i) => x - b.at[i]).find((d) => d !== 0) ?? String(a.stage.since ?? "").localeCompare(String(b.stage.since ?? ""));
  return placed.sort(compare).map((x) => x.stage);
}

/**
 * The stages a tick starts, in order (logic.mjs stageOrder), each `{issue, kind, ...its rank}`: the PRs sent back to
 * rebase (`sentBack`) and the other `ready` Objectives, by `ranks` (logic.mjs startRanks).
 */
export const startOrder = ({ sentBack, ready, ranks }) => stageOrder([...sentBack.map((n) => [n, "rebase"]), ...ready.filter((n) => !sentBack.includes(n)).map((n) => [n, "work"])].map(([issue, kind]) => ({ issue, kind, ...ranks.get(issue) })));

/** A failed spend read is Infinity (dispatch.mjs daySpend). A zero limit disables the cap. */
export const dailyCapReached = (spentToday, dailyUsd) => Number(dailyUsd) > 0 && spentToday >= Number(dailyUsd);

/**
 * Choose the issues to start. Pure: the caller supplies what GitHub said.
 *  issues:      open issues with the objective label; each {number, labels, blockedBy?: [{number, state, repo}],
 *               relationsUnread?: {why, next} when its blocked-by relations could not be read (relationFacts)}
 *  repo:        the repository's `owner/name`: a blocker in another one is named with it (blockerName)
 *  statuses:    {number: state}, each Objective's state as reconcile decided it (lib/reconcile.mjs); Queued when absent
 *  held:       {number: reason} for Queued issues the caller holds back for now (a requeue's backoff)
 *  maxConcurrent, dailyUsd, spentToday (the known dollars daily_usd compares), unknownToday (runs of unknown cost
 *               today, usage.mjs UNKNOWN_WHY: shown beside the figure, never counted as dollars), billingToday (the
 *               known dollars by billing, usage.mjs BILLING: said beside the figure; daily_usd compares them all)
 *  waits:      {number: the number whose PR it waits for in the merge order} (startRanks)
 *  openPrs:    {number: its own open PR's number}, for each that has one, and
 *  sentBack:   PRs already cleared for a rebase by the review pass. They compete for the same work slots and spend.
 *  paused:     the numbers of those whose stage is paused: under way (stageOrder); of equal ones the older PR first (#1696)
 *  ahead:      {number: the name of the one open blocker it may be built ahead on} (#1729, ahead-start.mjs): that
 *               blocker holds it no more; it starts after its equals (stageOrder) that no blocker holds
 *  deferred:   {number: reason} for issues that wait before their next start (a vendor quota's backoff)
 *  running:     the repository's Running Objectives, every route's (max_concurrent caps the repository as a whole);
 *               when absent, the Running ones among `issues`
 * Returns {ready: [numbers], skipped: [{number, reason, code?}], running, reason}: `reason` is for people; `code`
 * DAILY_CAP marks the entries daily_usd held back, which the dispatcher wakes for at the UTC day's turn, and UNDECIDED
 * those whose readiness this tick could not decide.
 */
export function selectReady({ issues, repo = null, statuses = {}, held = {}, waits = {}, openPrs = {}, sentBack = [], paused = [], ahead = {}, maxConcurrent, dailyUsd, spentToday = 0, unknownToday = 0, billingToday = null, deferred = {}, running: repoRunning = null }) {
  const skipped = [];
  let running = 0;
  const free = [];
  for (const issue of issues) {
    const state = statuses[issue.number] ?? "Queued";
    if (state === "Running") running += 1;
    if (sentBack.includes(issue.number)) continue;
    if (NOT_READY_STATUSES.has(state)) {
      skipped.push({ number: issue.number, reason: state });
      continue;
    }
    // Its REST relations were not read (relationFacts): unknown, never "none". A rate limit is this tick's; a refusal
    // lasts until fixed, so its reason names the cause and the fix and promises no next tick.
    if (issue.relationsUnread) {
      const { why, next } = issue.relationsUnread;
      skipped.push({ number: issue.number, reason: next ? `blocked-by relations not read (${why}); next tick` : `blocked-by relations not read: ${why}`, code: UNDECIDED });
      continue;
    }
    if (deferred[issue.number]) {
      skipped.push({ number: issue.number, reason: deferred[issue.number], code: UNDECIDED });
      continue;
    }
    const open = openBlockersOf(issue, repo);
    // Not the one open blocker it is built ahead on (#1729, `ahead`): that one's finished code is what its stage starts on.
    if (open.count && !(Object.hasOwn(ahead, issue.number) && open.count === 1 && open.names[0] === ahead[issue.number])) {
      skipped.push({ number: issue.number, reason: `blocked by ${[...open.names, ...waitsBeside(open)].join(", ")}`, ...(open.names.length || open.children ? {} : { code: UNDECIDED }) });
      continue;
    }
    if (Object.hasOwn(held, issue.number)) {
      skipped.push({ number: issue.number, reason: held[issue.number], code: UNDECIDED });
      continue;
    }
    free.push(issue);
  }
  const ranks = startRanks({ issues, repo, statuses, waits, openPrs, paused });
  const prRank = (i) => openPrs[i.number] ?? Number.MAX_SAFE_INTEGER;
  // Of equals, an Objective no blocker holds starts before one built ahead: the slot goes first to work nothing can undo.
  const early = (i) => (Object.hasOwn(ahead, i.number) ? 1 : 0);
  free.sort((a, b) => early(a) - early(b) || prRank(a) - prRank(b) || a.number - b.number);
  const candidates = startOrder({ sentBack, ready: free.map((i) => i.number), ranks });
  if (Number.isFinite(repoRunning)) running = repoRunning;

  if (dailyCapReached(spentToday, dailyUsd)) {
    // A spend that could not be read is no figure: the gate holds, and says why.
    const said = Number.isFinite(spentToday) ? `${spendText({ usd: spentToday, unknown: unknownToday, byBilling: billingToday })} of $${Number(dailyUsd)}` : "today's spend could not be read";
    for (const c of candidates) skipped.push({ number: c.issue, reason: `daily_usd reached (${said})`, code: DAILY_CAP });
    return { ready: [], skipped, running, reason: "daily_usd reached" };
  }
  const slots = Math.max(0, Number(maxConcurrent) - running);
  const ready = candidates.slice(0, slots).map((c) => c.issue);
  for (const c of candidates.slice(slots)) skipped.push({ number: c.issue, reason: "max_concurrent reached", ...(c.kind === "rebase" ? { code: NO_ROOM } : {}) });
  return { ready, skipped, running, reason: ready.length ? "" : slots === 0 ? "max_concurrent reached" : "nothing ready" };
}

/**
 * The dollars `records` hold: `{usd, unknown, byBilling}`, `usd` the known dollars (reported figures only), `unknown` the
 * runs of unknown cost among them (usage.mjs UNKNOWN_WHY, unknownRuns), never read as $0, and `byBilling` the known
 * dollars by what they are (usage.mjs BILLING: the records' `usdByBilling` summed; absent when none names one). Every cap compares `usd` alone,
 * whatever its billing, and the stage goes on, so a cap can be passed by spend that was never reported; every shown
 * total says "plus N runs of unknown cost" and what its dollars are (spendText).
 */
export function sumSpend(records) {
  let usd = 0;
  let unknown = 0;
  for (const r of records || []) {
    // A negative figure (a forged or broken usage report) is no spend: it never lowers the job's or the day's total.
    if (r && typeof r.usd === "number" && Number.isFinite(r.usd)) usd += Math.max(0, r.usd);
    unknown += unknownRuns(r);
  }
  const byBilling = addBilling(...(records || []).map((r) => r?.usdByBilling));
  return { usd, unknown, ...(Object.keys(byBilling).length ? { byBilling } : {}) };
}

/**
 * "$1.20", "$1.20 API-equivalent at list prices, on the subscription plus 2 runs of unknown cost", "unknown", "unknown,
 * 2 runs": a total (sumSpend's `{usd, unknown, byBilling}`) as it is shown, worded as usdText words a stage's, with how
 * its dollars are billed (usage.mjs billingText). Nothing known beside runs of unknown cost, or a total that is no
 * number (one that could not be read), is "unknown", never $0.
 */
export function spendText({ usd, unknown = 0, byBilling = null }) {
  if (typeof usd !== "number" || !Number.isFinite(usd) || (usd === 0 && unknown > 0)) return unknownAlone(unknown);
  return `$${usd.toFixed(2)}${billingText(usd, byBilling)}${unknownText(unknown)}`;
}

/** "unknown", or "unknown, 3 runs": a figure with nothing known, as spendText and usdText both word it. */
const unknownAlone = (n) => `unknown${n > 1 ? `, ${n} runs` : ""}`;


// --------------------------------------------------------------- exit logic

/** How long a worker's Block or Question reason may run in a notice before it is shortened (clip). */
export const REASON_MAX = 200;

/**
 * `text` cut to at most `max` characters on a word boundary, ending in "…" when anything was cut; a single word longer
 * than half of `max` (a URL, a path) is cut inside it instead. Shorter text comes back trimmed and otherwise unchanged.
 */
export function clip(text, max = REASON_MAX) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  // Room for the "…": a space at max - 1 is itself a boundary, otherwise the last space before it.
  const at = /\s/.test(s[max - 1]) ? max - 1 : s.slice(0, max - 1).search(/\s\S*$/);
  let cut = s.slice(0, at > max / 2 ? at : max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.replace(/[\s,;:.\-\u2013\u2014]+$/, "")}…`;
}

/**
 * Why a stage Blocked, as a code: a closed list, written on each Blocked notice (blockMarker) so the bench scorer decides
 * the External bucket on structure, never on the reason's words. `external`: outside Pendulum and outside the work, so
 * the 1.0 streak skips an Objective whose only stops were these (bench/README.md, Block causes). Anything Pendulum cannot place
 * is `pendulum`, never external.
 */
/**
 * #1595: the cause resolveMerge (update.mjs) refuses a conflict pass's merge with when the pass asked a Question under the
 * Question rule: not a Block's cause, but the mark that the stage asks (questionAsked).
 */
export const QUESTION_CAUSE = "question";

/**
 * The exit for a refusal `reason` with cause `cause`: a Question with the conflict pass's questions when the cause is
 * QUESTION_CAUSE, else null. Both stages ask through decideExit.
 */
const questionAsked = (reason, cause) => (reason && cause === QUESTION_CAUSE ? { exit: "question", reason } : null);

export const BLOCK_CAUSES = Object.freeze({
  "max-usd": Object.freeze({ external: true, what: "Pendulum's max_usd cap reached" }),
  "max-objective-usd": Object.freeze({ external: true, what: "Pendulum's max_objective_usd cap reached: the Objective's known spend across its stages" }),
  "gateway-budget": Object.freeze({ external: true, what: "the Vercel AI Gateway or OpenRouter refused for its own budget or credits" }),
  "provider-quota": Object.freeze({ external: true, what: "a provider's quota, usage limit, plan limit or billing refusal: the model provider (a subscription's usage limit included), GitHub's Git LFS storage, GitHub's API rate limit spent until a reset past the stage's deadline, or the sandbox vendor's plan" }),
  outage: Object.freeze({ external: true, what: "a provider or GitHub outage Pendulum waited or retried through by its rules, this machine's own network included (lib/network.mjs)" }),
  setup: Object.freeze({ external: false, what: "a setup gap: a credential or payment method, a secret, a host, an install, any other Git LFS refusal, the repository's settings or rules, the author's access" }),
  work: Object.freeze({ external: false, what: "the work: the worker's own Block, validation red, review findings, a protected path, the Objective's size, an edit to the Objective after its plan" }),
  pendulum: Object.freeze({ external: false, what: "Pendulum itself: a crash, a lost or stuck stage, an exit it could not apply, or a cause it did not place" }),
});

/**
 * Why Pendulum resumed a Block by itself, by its `resumed` record's `cause` (reconcile.mjs RESUME_CAUSES): the record's
 * reason, and what the stage it starts says on its card's Set up row (progress-card.mjs).
 */
export const RESUME_REASONS = Object.freeze({
  commands: "resumed by Pendulum: the setup, install or validation settings its stages run with changed since its Block",
  launch: "resumed by Pendulum: its sandbox did not start the harness before, which was Pendulum's own failure",
  unjudged: "resumed by Pendulum: its progress judge could not decide before, and this version of Pendulum decides from facts first",
});

/** The reason of a `resumed` record of cause `cause` (RESUME_REASONS), or null for no such cause. */
export const resumeReason = (cause) => (Object.hasOwn(RESUME_REASONS, cause ?? "") ? RESUME_REASONS[cause] : null);

/** A queue failure on the note, answer pass and card (which keeps only the fact of uncertain triage).
 * With the failed check's detail, the same cause in the Block's sentence. */
export function queueRedCause({ cancelled, limit, unsure } = {}, detail = null) {
  if (cancelled) return `${cancelled}, no fix pass`;
  if (limit) return detail ? `failed: ${limit},` : limit;
  if (unsure) return detail ? `failed (${detail}); ${unsure},` : unsure === true ? "Pendulum could not tell whose failure it was" : unsure;
  return detail ? `failed in this PR's own change (${detail})` : "the PR's own change";
}

/** How a Block says its fix pass got no judgement of progress (session.mjs validationLoop, queueRedSteps). */
export const UNJUDGED_PROGRESS = "could not be judged for progress";

/** A Block's ways on (session.mjs nextStep): resume, resume once the work's cause is fixed, restart, replan, or none. */
export const BLOCK_NEXT = Object.freeze(["resume", "work", "restart", "replan", "none"]);

/**
 * The Blocked notice's cause line; a code outside BLOCK_CAUSES is written as `pendulum`. `pr`: the PR the Block is about,
 * when it has one. `stage` and `reason`: the stage that Blocked and why, as the notice's text says them
 * (blockReasonOf). `next`: its way on (session.mjs nextStep's code, BLOCK_NEXT), which `pendulum resume` reads.
 */
export const blockMarker = (cause, pr = null, { stage = null, reason = null, next = null } = {}) =>
  recordLine("block", { cause: Object.hasOwn(BLOCK_CAUSES, cause) ? cause : "pendulum", ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}), ...(typeof stage === "string" && stage ? { stage } : {}), ...(typeof reason === "string" && reason ? { reason } : {}), ...(BLOCK_NEXT.includes(next) ? { next } : {}) });

/** The notice's last cause line's record (Pendulum's: applyExit writes it after the sanitised reason and output), or null. */
const blockRecordOf = (body) => lastRecord(body, "block");
/** The stage and the reason a Blocked notice records (blockMarker), `{stage, reason}`, or null when it records neither. */
export function blockReasonOf(body) {
  const r = blockRecordOf(body);
  const str = (x) => (typeof x === "string" && x ? x : null);
  return r && (str(r.stage) || str(r.reason)) ? { stage: str(r.stage), reason: str(r.reason) } : null;
}
/** The way on a Blocked notice records (blockMarker's `next`: BLOCK_NEXT), or null when it records none. */
export function blockNextOf(body) {
  const next = blockRecordOf(body)?.next;
  return BLOCK_NEXT.includes(next) ? next : null;
}
/** The cause a Blocked notice records (blockMarker), or null: none written (an older notice) or not on the list. */
export function blockCauseOf(body) {
  const cause = blockRecordOf(body)?.cause;
  return typeof cause === "string" && Object.hasOwn(BLOCK_CAUSES, cause) ? cause : null;
}

/**
 * Each agent file's model (checkout.mjs agentModel) and the settings that choose it. Claude's bug pass
 * always uses its pin (inputs.mjs MODEL_DEFAULTS). Each reviewer call passes its own effort. The
 * implementer's file carries the stage's subagentEffort (checkout.mjs agentEffort).
 */
export const AGENT_MODELS = Object.freeze({
  implementer: Object.freeze({ model: "subagent", effort: "subagentEffort", what: "sub-agent", label: "pendulum:subagent-model:", variable: "PENDULUM_SUBAGENT_MODEL" }),
  reviewer: Object.freeze({ model: "reviewer", what: "reviewer", label: "pendulum:reviewer-model:", variable: "PENDULUM_REVIEWER_MODEL" }),
  "bug-reviewer": Object.freeze({ model: "bug", what: "reviewer", label: "pendulum:reviewer-model:", variable: "PENDULUM_REVIEWER_MODEL" }),
});

/** refusalReason for a sub-agent's model refused (usage.mjs subAgentRefusal): the agent, and what chose its model. */
function subAgentRefusalReason(r, fields) {
  const pin = Object.hasOwn(AGENT_MODELS, r.subAgent) ? AGENT_MODELS[r.subAgent] : null;
  const who = r.subAgent ? `its \`${r.subAgent}\` sub-agent` : "a sub-agent";
  const fix = pin ? `the ${pin.what} model, which a \`${pin.label}<id>\` label on the issue (else ${pin.variable}) chooses: name a model this login serves, then resume` : "the agent's own model: name one this login serves in the agent's file, or fix the credential's account";
  return `${r.harness} was refused by its provider for ${who}${fields ? ` (${fields})` : ""}${r.message ? `: ${clip(r.message)}` : ""}; the run was stopped, since the main session would go on without that work. The fix is ${fix}`;
}

/**
 * The Blocked reason for a provider's refusal (usage.mjs providerRefusal): the harness, the status, type and code, and the
 * provider's own message shortened (clip). Retrying cannot pass it, so the fix is the credential's account or the settings.
 */
export function refusalReason(r) {
  const fields = refusalFields(r);
  if (usageLimited(r)) return usageLimitReason(r);
  if (typeof r.subAgent === "string") return subAgentRefusalReason(r, fields);
  return `${r.harness} was refused by its provider${fields ? ` (${fields})` : ""}${r.message ? `: ${clip(r.message)}` : ""}; not retried: the fix is on the credential's account or in the harness settings, not in the code`;
}

/**
 * The Blocked (or paused) reason for a subscription's usage limit (usage.mjs usageLimited): the harness, the fields, the
 * reset when the harness reported it (`resetAt`, ms), and why no other model ran: every model of the subscription draws
 * on the same limit. A limit the model has to itself (usage.mjs modelLimited) says so instead, met by a pass that has no
 * stand-in (harness.mjs standIn: only reviewer, comparison and decision calls do). Never the provider's prose: the reset is the
 * structured one.
 */
export function usageLimitReason(r, { waited = false } = {}) {
  const fields = refusalFields(r);
  const reset = Number.isFinite(r.resetAt) ? whenText(r.resetAt) : null;
  const own = modelLimited(r);
  const why = `${r.harness} reached ${own ? "its model's own usage limit" : "its subscription's usage limit"}${fields ? ` (${fields})` : ""}${reset ? `, which resets at ${reset}` : ", with no reset time reported"}`;
  if (waited) return `${why}; the stage waited for the reset until its time ran out. Resume to run it again.`;
  if (own) return `${why}; not run again on another model: only reviewer, comparison and decision calls move to the harness's fallback. Resume ${reset ? "after the reset" : "once the limit has reset"}.`;
  return `${why}; not run again on another model, since every model of the subscription draws on the same limit. Resume ${reset ? "after the reset" : "once the limit has reset"}.`;
}

/**
 * A Question from the worker's exit record: `reason`, its first question cut short (clip) for the one-line places (the
 * exit line, the cards), and `question`, every question it asks whole, which the Question comment holds (session.mjs
 * questionComments); else the generic line.
 */
export const openQuestion = (record) => {
  const qs = record?.questions ?? [];
  if (!qs.length) return { exit: "question", reason: "a choice here is the owner's by the Question rule" };
  return { exit: "question", reason: `question: ${clip(qs[0])}`, question: qs.length === 1 ? qs[0] : qs.map((q, i) => `${i + 1}. ${q}`).join("\n\n") };
};

/**
 * A worker's own Block: its reason, shortened, then the error each held unproven entry's command failed with (#1180, the
 * first UNPROVEN_NAMED that quote one), the hosts its sandbox denied and the variables its shell lacked when it named
 * them. The entries its record lists unproven that hold (heldUnproven, with `ciChecks` and `answered` as
 * unprovenBlocked takes them) are its `unprovenEntries`, as on the unproven-entry hold, so a misnamed proof of one goes
 * back to the agent and, restated as one no stage here can run, becomes the plan-time Question (#1139: ledger.mjs
 * planExit `held`, proofs.mjs lateQuestion). `ownBlock` beside them marks the Block as the worker's, whose reason that
 * Question keeps.
 */
const workerBlocked = (record, ciChecks = [], answered = []) => {
  const heldList = heldUnproven(record, ciChecks, answered);
  const held = heldList.map((u) => u.entry);
  const errors = heldList.filter((u) => u.error).slice(0, UNPROVEN_NAMED).map((u) => `; "${clip(u.entry, UNPROVEN_CLIP)}" failed with \`${u.error}\``).join("");
  return { exit: "blocked", reason: `worker blocked: ${clip(record.reason || "no reason given")}${errors}`, cause: record.deniedHosts?.length || record.missingSecrets?.length ? "setup" : "work", ...(record.deniedHosts?.length ? { deniedHosts: record.deniedHosts } : {}), ...(record.missingSecrets?.length ? { missingSecrets: record.missingSecrets } : {}), ...(held.length ? { unprovenEntries: held, ownBlock: true } : {}) };
};

/**
 * A work pass's own Block that names no cause a person must act on (#926, #1031, #1047): its exit record is `blocked`,
 * it asked no Question, and it names no setup cause (a denied host, a missing secret, an entry unproven for the sandbox
 * or a denied host) and no split past max_parts. Decided on the record's fields alone, never on the pass's wording: a
 * note or an `unproven` entry of `other` explaining why it stopped is still no cause.
 */
const selfStopped = (record) =>
  record?.exit === "blocked" && !record.questions?.length && !record.deniedHosts?.length && !record.missingSecrets?.length && !record.partsNeeded && !(record.unproven || []).some((u) => u.why !== "other" || u.hosts?.length);

/** The plan items a record claims that no earlier pass of this stage claimed (`carried`). */
const newlyClaimed = (record, carried = []) => (record?.delivers || []).filter((d) => !carried.includes(d));

/**
 * A work pass's own Block with nothing done (#926, #1031): selfStopped, and the pass committed nothing (`commits`, the
 * commits since it began) and claimed no plan item an earlier pass of the stage had not (`carried`). Such a pass gets
 * one more pass from the same base before the stage Blocks. A cap, a death or a refusal is the harness's, decided before
 * (the attempt loop).
 */
export const causelessBlock = (record, { commits, carried = [] }) => selfStopped(record) && commits === 0 && !newlyClaimed(record, carried).length;

/**
 * A work pass's own Block after progress (#1047): selfStopped, and the pass committed (`commits` > 0) or claimed a plan
 * item no earlier pass of the stage had (`carried`). The stage runs another pass on the same branch, briefed on what is
 * left (continueBrief), for as long as passes keep making progress and the stage's wall clock and budget last; a pass
 * that then does nothing is causelessBlock's.
 */
export const unfinishedBlock = (record, { commits, carried = [] }) => selfStopped(record) && (commits > 0 || newlyClaimed(record, carried).length > 0);

/**
 * The note the pass after an unfinishedBlock gets below its task card: what the passes before it did and said, the plan
 * items not yet delivered on the branch (`planText`, plan.json; ledger.mjs parsePlan), and that its `delivers` names every
 * item the PR delivers, earlier passes' included. `carried`: the items earlier passes claimed; `commits`: theirs, in all.
 * Returns {text, open}: the note, and the ids of the items it lists as left (none when plan.json cannot be read).
 * `paused` (#1078): the pass continues a stage a usage limit paused during a further pass, on its kept checkout with
 * new hand-off folders (continue.mjs keptPrompt): it goes on from $PENDULUM_IN/plan.md, and writes plan.json again.
 */
export function continueBrief({ why, carried = [], commits = 0, planText = null, parse, paused = false }) {
  const plan = parse ? parse(planText) : null;
  const dropped = new Set((plan?.drop || []).map((d) => d.id));
  const open = (plan?.items || []).filter((i) => !i.done && !dropped.has(i.id) && !carried.includes(i.id));
  const did = [commits > 0 ? `${commits} commit${commits === 1 ? "" : "s"} on this branch` : "", carried.length ? `plan item${carried.length === 1 ? "" : "s"} ${carried.join(", ")} delivered` : ""].filter(Boolean).join(" and ");
  const text = [
    "---",
    "",
    `An earlier work pass of this stage made progress (${did || "progress"}) and then stopped short of the acceptance, naming no cause a person must act on. ${paused ? "The pass the usage limit stopped was continuing it, and this pass goes on from there" : "Pendulum started this pass to continue it"}. It said: ${clip(why || "no reason given")}`,
    "",
    paused ? "Continue from where the branch and $PENDULUM_IN/plan.md stand; do not redo or revert finished items." : "Continue from where the branch and $PENDULUM_OUT/plan.md stand; do not redo or revert finished items.",
    open.length ? `Plan items not yet delivered on this branch:\n${open.map((i) => `- ${i.id}: ${clip(i.text)}`).join("\n")}` : paused ? "This pass's hand-off folders are new, so $PENDULUM_OUT holds no plan yet: write $PENDULUM_OUT/plan.md and $PENDULUM_OUT/plan.json again, from $PENDULUM_IN/plan.md, before your exit record." : "Read $PENDULUM_OUT/plan.json for the plan items not yet delivered on this branch.",
    carried.length ? `Your exit record's \`delivers\` names every item this PR delivers, ${carried.join(", ")} included.` : "",
  ]
    .filter((l, n, all) => l !== "" || all[n - 1] !== "")
    .join("\n");
  return { text, open: open.map((i) => i.id) };
}

/** The reason a second Block with nothing done adds (causelessBlock): the pass before it stopped the same way, and why. */
/** The note a Block posts after a retried pass that did nothing (#1031): its own, then the first pass's when it differs. */
export const withFirstNote = (note, first) => {
  const own = String(note || "").trim();
  const before = String(first || "").trim();
  if (!before || own.includes(before)) return own;
  return `${own ? `${own}\n\n` : ""}The pass before this one did nothing and wrote:\n\n${before}`;
};
export const causelessAgain = (first) => `the pass before this one also stopped with nothing done (no commit, plan item or question): ${first || "no reason given"}`;

/**
 * A host name as DNS spells it, in lower case: two or more labels of letters, digits and inner hyphens, at most 63
 * characters each and 253 in all, the last starting with a letter. No IP address, port, path, wildcard or space, so a
 * value that passes is safe to quote in a GitHub comment.
 */
export const isHostName = (h) => typeof h === "string" && h.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h);

/** At most this many denied hosts are kept from an exit record. */
export const DENIED_HOSTS_MAX = 10;

/** An exit record's `deniedHosts`: its strings that are host names (isHostName, after trim and lower case), once each. */
export const deniedHostsOf = (v) => [...new Set((Array.isArray(v) ? v : []).filter((h) => typeof h === "string").map((h) => h.trim().toLowerCase()).filter(isHostName))].slice(0, DENIED_HOSTS_MAX);

/** Why an acceptance entry went unproven (exit record `unproven`): a host the sandbox denied, the sandbox itself, else. */
export const UNPROVEN_WHY = ["denied-host", "sandbox", "other"];

/** At most this many unproven entries are kept from an exit record. */
export const UNPROVEN_MAX = 10;

/** How long an unproven entry's quoted error may run (unprovenOf), on one line. */
const UNPROVEN_ERROR_CLIP = 200;

/**
 * An exit record's `unproven` (#792): each acceptance entry the worker could not prove through its stated path, as
 * {entry, command, why, hosts, check?, error?}, `entry` its id (acceptance.json's, as plan.json names it). Absent, null or [] is none. `check` (#811) is the required check the worker names as
 * running the entry's command, kept as written (trimmed); unprovenBlocked decides whether it is one the repository lists. `error` (#1180) is
 * what the command failed with, as the worker quotes it (a browser's launch refusal), on one line, its backticks made
 * quotes; the Block quotes it. A string item is an entry with no command; an object needs
 * `entry` or `command` text; any other item is dropped. `why` outside UNPROVEN_WHY is "other"; `hosts` keeps host names
 * only (deniedHostsOf). Fails closed: a value that is not a list, or a list of which no item could be read, is one
 * entry saying so, so a delivered exit still holds.
 */
export function unprovenOf(v) {
  if (v === undefined || v === null) return [];
  const unreadable = [{ entry: "the exit record's `unproven` field, which could not be read", command: "", why: "other", hosts: [] }];
  if (!Array.isArray(v)) return unreadable;
  const out = [];
  for (const item of v) {
    const o = typeof item === "string" ? { entry: item } : item && typeof item === "object" && !Array.isArray(item) ? item : null;
    const entry = typeof o?.entry === "string" ? o.entry.trim() : "";
    const command = typeof o?.command === "string" ? o.command.replace(/`/g, "'").trim() : "";
    if (!entry && !command) continue;
    const check = typeof o.check === "string" ? o.check.trim() : "";
    const error = typeof o.error === "string" ? clip(o.error.replace(/`/g, "'").replace(/\s+/g, " "), UNPROVEN_ERROR_CLIP) : "";
    out.push({ entry: clip(entry || command), command: clip(command), why: UNPROVEN_WHY.includes(o.why) ? o.why : "other", hosts: deniedHostsOf(o.hosts), ...(check ? { check: clip(check, 100) } : {}), ...(error ? { error } : {}) });
  }
  return v.length && !out.length ? unreadable : out.slice(0, UNPROVEN_MAX);
}

/**
 * The entries a record lists unproven that hold it: all but one whose `check` is among `ciChecks` (a required check
 * proves it, #811) and one in `answered` (a maintainer decision placed its proof elsewhere).
 */
function heldUnproven(record, ciChecks = [], answered = []) {
  const listed = (ciChecks || []).filter(Boolean);
  const settled = new Set((answered || []).map(entryKey));
  return (record?.unproven || []).filter((u) => !(u.check && listed.includes(u.check)) && !settled.has(entryKey(u.entry)));
}

/** How many unproven entries, and open questions beside them, a Block names before "and N more"; each is clipped to UNPROVEN_CLIP. */
const UNPROVEN_NAMED = 3;
const UNPROVEN_CLIP = 100;

/**
 * The Block of an exit record that is not blocked but names unproven acceptance entries (unprovenOf): never to review or
 * merge (#792), whether the worker delivered or asked a Question (whose questions it names too). The reason names the
 * first UNPROVEN_NAMED entries, each with its command, the error it failed with and why, clipped so the notice stays whole (applyExit's 2000
 * characters); `deniedHosts` (every denied-host entry's hosts) lets the stage's backend add the fix that allows them
 * (backend.mjs deniedFix, deniedHostsFix: the host label or the setting). Cause `work`. Null for any other record.
 * An entry whose `check` is one of `ciChecks` (PENDULUM_CI_CHECKS) is proven by that required check, which the merge
 * already waits for (#811): it holds nothing. One naming a check the repository does not list still holds, and says so.
 * So does an entry in `answered` (ids: proofs.mjs decidedEntries), whose proof a maintainer decision placed elsewhere.
 * The Block's `unprovenEntries` names the entries it holds on (proofs.mjs lateQuestion reads it).
 */
export function unprovenBlocked(record, ciChecks = [], answered = []) {
  if (!record || record.exit === "blocked" || !record.unproven?.length) return null;
  const listed = (ciChecks || []).filter(Boolean);
  const list = heldUnproven(record, ciChecks, answered);
  if (!list.length) return null;
  const checksNote = listed.length ? `the required checks are ${listed.map((c) => `\`${c}\``).join(", ")}` : "the repository lists no required checks";
  const tick = (h) => `\`${h}\``;
  const why = {
    "denied-host": (u) => `the sandbox denied ${u.hosts.length ? u.hosts.map(tick).join(", ") : "a host it needs"}`,
    sandbox: () =>
      listed.length
        ? `the harness's sandbox cannot run it; the exit record names no required check that runs it (${checksNote}): the worker names the one that does as the entry's \`check\`, or one is added to \`PENDULUM_CI_CHECKS\` (docs/INSTALL.md)`
        : "the harness's sandbox cannot run it; the check belongs in CI as a required check listed in `PENDULUM_CI_CHECKS` (docs/INSTALL.md), so no merge goes ahead without it",
    other: () => "the worker could not run it",
  };
  const whyOf = (u) => (u.check ? `it names \`${u.check}\`, which is not a required check here (${checksNote})` : why[u.why](u));
  const more = (all) => (all.length > UNPROVEN_NAMED ? `; and ${all.length - UNPROVEN_NAMED} more` : "");
  const one = (u) => `"${clip(u.entry, UNPROVEN_CLIP)}"${u.command ? ` (\`${clip(u.command, UNPROVEN_CLIP)}\`)` : ""}${u.error ? ` failed with \`${u.error}\`` : ""}: ${whyOf(u)}`;
  const deniedHosts = deniedHostsOf(list.filter((u) => u.why === "denied-host").flatMap((u) => u.hosts));
  const n = list.length === 1 ? "1 acceptance entry" : `${list.length} acceptance entries`;
  const qs = record.exit === "question" ? record.questions || [] : [];
  const asked = qs.length ? `. It also asks: ${qs.slice(0, UNPROVEN_NAMED).map((q) => `"${clip(q, UNPROVEN_CLIP)}"`).join("; ")}${more(qs)}` : "";
  return { exit: "blocked", reason: `${record.exit === "question" ? "a Question" : "delivered"} with ${n} not proven through its stated path: ${list.slice(0, UNPROVEN_NAMED).map(one).join("; ")}${more(list)}${asked}`, cause: "work", unprovenEntries: list.map((u) => u.entry), ...(deniedHosts.length ? { deniedHosts } : {}) };
}

/** Whether `host` is on a sandbox allow list: named exactly, or under a `*.` entry, in any case (host names are case-insensitive). */
export const allowedBy = (host, domains) => {
  const h = String(host).toLowerCase();
  return domains.some((entry) => {
    if (typeof entry !== "string") return false;
    const d = entry.toLowerCase();
    return d === h || (d.startsWith("*.") && h.endsWith(d.slice(1)));
  });
};

/**
 * The fix line of a Block whose worker named the hosts its sandbox denied. For this Objective alone: a person who can
 * push applies a `pendulum:host:<host>` label for each (choice.mjs HOST_PREFIX; a host too long for GitHub's 50-character
 * label limit is left to the setting), then re-applies the label. For every Objective: PENDULUM_LOCAL_DOMAINS (local
 * mode) or the `allowed_domains` input (`route` "runner": Actions or a cloud sandbox). Hosts the sandboxes already allow
 * (`domains`) are left out, since allowing them again fixes nothing; null when none is left, so the Block keeps the
 * generic fix. `who`: what denied them, as the notice names it.
 */
export function deniedHostsFix(hosts, domains = [], route = "local", who = route === "runner" ? "The harness's sandbox" : "The local sandbox") {
  const left = deniedHostsOf(hosts).filter((h) => !allowedBy(h, domains));
  if (!left.length) return null;
  const them = left.length === 1 ? "it" : "them";
  const tick = (h) => `\`${h}\``;
  const labels = left.map((h) => `pendulum:host:${h}`).filter((l) => l.length <= 50);
  const short = labels.length < left.length ? " (the rest are too long for a label)" : "";
  const alone = labels.length ? `a person who can push applies ${labels.map(tick).join(", ")} to this issue${short}, which opens ${labels.length === 1 ? "it" : "them"} to this Objective alone, then resumes. To open ${them} to every Objective, ` : "";
  return `${who} denied ${left.map(tick).join(", ")}. If the Objective needs ${them}, ${alone}add ${them} to ${hostSetting(route)}, then resume.`;
}

/**
 * The setting that opens a host to every Objective on `route`: local mode's PENDULUM_LOCAL_DOMAINS, or on Actions and
 * in a cloud sandbox ("runner") each harness's sandbox's, the workflow's `allowed_domains` input (harness.mjs
 * claudeRunner, codexRunner, copilotRunner).
 */
export const hostSetting = (route) => (route === "runner" ? "the Pendulum workflow's `allowed_domains` input (or `PENDULUM_ALLOWED_DOMAINS` in its env block)" : "`PENDULUM_LOCAL_DOMAINS` (a running `serve` takes the workflow's at its next settings read, your shell's when it restarts)");

/** session.mjs exitRecord's `basis` for a record it filled in without asking, the pass it would follow being cut off. */
export const CUT_OFF_BASIS = "cut off";

/**
 * The Block of a pass runHarness gave up on as cut off by its provider or the network after its reruns (usage.mjs
 * cutOffStands; `lostToOutage` counts the earlier runs it cut off too): the provider's stop, cause `outage`, naming every
 * run and the last one's error. Null for any other record.
 */
export function cutOffStop(harness) {
  if (!cutOffStands(harness)) return null;
  const runs = 1 + (Number.isInteger(harness.lostToOutage) ? harness.lostToOutage : 0);
  return { exit: "blocked", reason: `the harness was cut off by its provider or the network in ${runs === 1 ? "its run" : `each of the pass's ${runs} runs`}: ${harness.error || "no error reported"}`, cause: "outage" };
}

/** A dead pass named in a Block, from its record: its cut-off (cutOffStop), else the error its harness ended on. */
const deathOf = (rec) => cutOffStop(rec)?.reason ?? `the harness died (${rec?.error || "no error reported"})`;

/**
 * Whether Pendulum's own validation outweighs a harness error (max turns, a late tool failure, a pass its provider cut
 * off), where the repository lists commands to run whole (`commands`, their count): the stage's validation (session.mjs
 * validationLoop's end) is green, or its commands passed on the head whose checks the PR's conflict with the default
 * branch then ended (`conflict` with `commandsGreen`). That stage ends for the dispatcher's send-back, and the rebased
 * head is validated again.
 */
export const validationOutweighs = (validation, commands) => commands > 0 && !!(validation?.green || (validation?.conflict && validation?.commandsGreen));

/**
 * A stage's exit when its validation may have ended on a Question about a red that waits for the hand-over (#1455,
 * `validation.awaited`: session.mjs awaitedQuestion's way on): `decide(validation)` is the stage's decideExit for a
 * validation end. A Question that stands at the exit carries Pendulum's way on; when none stands (the record was
 * replaced by a rebase's or the question check's, or the exit decides otherwise), the validation's Block does
 * (`unchanged`), decided again without the Question. Without `awaited`, `decide(validation)` as it is.
 */
export function awaitedExit(validation, decide) {
  const way = validation?.awaited;
  const first = decide(validation);
  if (!way) return first;
  if (first.exit === "question") return { ...first, reason: `${first.reason}; ${way}`, ...(first.question ? { question: `${first.question}; ${way}` } : {}) };
  return validation.question ? decide({ ...validation, question: false }) : first;
}

/**
 * decideExit's `validation` for the work stage, from its validation's end (session.mjs workValidation). Undefined when
 * that end decides nothing here: a Question, a PR that conflicts with the default branch (no red), or a fix pass a cap
 * or a refusal ended (`harness` without `died`: the caller hands those to decideExit as the harness's own). Handed to
 * the review stage, it is green as far as this stage reads. A fix pass that died (`died`) leaves its red standing: the
 * red is given with the dead pass's record (`fixDied`), so the stage Blocks on it and never ends as if nothing was red.
 */
export function exitValidation(validation) {
  if (!validation) return undefined;
  if (validation.handedOff) return { passes: validation.passes, green: true };
  const fixDied = !!validation.died && !validation.green && !validation.conflict;
  if (validation.question || validation.conflict || (!fixDied && (validation.died || validation.harness))) return undefined;
  const { passes, green, lastOutput, command, baseFailure, baseWait, notStarted, triageRefused, triageRefusedCause, scope, unchanged, freshPass, stalled, stalledCause, stalledUnjudged } = validation;
  return { passes, green, lastOutput, command, baseFailure, baseWait, notStarted, stuck: validation.stuck?.reason, stuckCause: validation.stuck?.cause, stuckCommands: validation.stuck?.commands === true, triageRefused, triageRefusedCause, scope, unchanged, freshPass, stalled, stalledCause, stalledUnjudged, ...(fixDied ? { fixDied: validation.harness || {} } : {}) };
}

/** A parent's run found nothing to commit. Point out what no sub-issue delivered and what only CI can prove. */
function wholeQuestion(record, answered, projectLines) {
  const settled = new Set((answered || []).map(entryKey));
  const unseen = (record.unproven || []).filter((u) => !settled.has(entryKey(u.entry)));
  const look = unseen.map((u) => ` Check the latest \`${u.check}\` run on the default branch for line "${clip(u.entry, UNPROVEN_CLIP)}".`).join("");
  const left = projectLines.map(({ id, text, issue, why }) => `line ${id} ("${clip(text, UNPROVEN_CLIP)}") left unfinished by #${issue}${why ? ` (${clip(why, UNPROVEN_CLIP)})` : ""}`).join(", ");
  const first = left ? ` Please check ${left} first.` : "";
  return { exit: "question", whole: true, reason: `Is this project done? The sub-issues have closed.${look} This run found ${unseen.length ? "the other lines" : "every line"} true on the default branch.${first} If you agree, close this issue as completed. Otherwise say what is missing in a comment here to start another run.` };
}

/**
 * The worker's exit, from what the run left behind.
 *  harness:    {ok: boolean, error?: string, budgetExceeded?: boolean, timedOut?: boolean, died?: number, refusal?: object,
 *              cutOff?: object and lostToOutage?: number (a pass still cut off by its provider or the network after
 *              its reruns: cutOffStop),
 *              deaths?: object[] (each dead pass's record, {error, cutOff?, lostToOutage?}: two of them Block
 *              naming both, as an outage only when each was cut off),
 *              progressUnknown?: string (why the fix passes' progress was unknown, and the red: session.mjs validationLoop)}
 *  pr:        {exists, draft, body} | null
 *  commits:    number of commits on the branch beyond the base
 *  validation: {passes: number, green: boolean, lastOutput?: string, baseFailure?: string, baseWait?: {branch, sha, jobs} (what
 *              it waits for: reds.mjs baseWaitOf), notStarted?: string, stuck?: string (a wait with
 *              nothing failed: checksNotStarted's reason), triageRefused?: string (refusedRerunText), triageRefusedCause?: its cause (refusedRerunCause), scope?: string (fixScopeReason), scopeCause?: its cause when not the work's,
 *              stuckCause?: string (the wait's cause, checksNotStarted), unchanged?: {reason, cause} (a fix pass that
 *              committed nothing on a red head: session.mjs unchangedBlock), freshPass?: string (the head a fresh worker
 *              pass was given after a fix pass changed nothing on it, when the red after it is the last), stalled?: string
 *              (why the fix pass before the last red made no progress, or could not be judged, naming that red: session.mjs
 *              validationLoop), stalledCause?: its Block's cause (`work`; `pendulum` or `outage` when the judgement was not made),
 *              fixDied?: object (the record of the fix pass that died on the last red: exitValidation)}
 *  protectedHits: string[]
 *  record:     the harness's exit record {exit, reason, questions, deniedHosts?, missingSecrets?, unproven?} (parseExitRecord), or null
 *  recordBasis: where the record came from (session.mjs exitRecord `basis`); "none" when Pendulum filled it in because
 *              the harness left none and the ask could not run or got none, so it is not the worker's own reason;
 *              CUT_OFF_BASIS when it was not asked because the pass it would follow was cut off (usage.mjs cutOffStands):
 *              the record's reason is that cut-off's, and it Blocks as the provider's stop
 *  question:   boolean, when the caller has already decided whether a question is open
 *              (the review job: the PR's draft state after the answer pass, so a human's
 *              "mark ready" answers it)
 *  reviewUnaddressed: number (review pass: findings still open, session.mjs unaddressedReviewComments)
 *  pushRejected: why Pendulum's push was refused or rejected (outbox.mjs); any such push Blocks
 *  pushCause:  that Block's cause when not the work's (outbox.mjs errorCause: the fence check could not judge a file)
 *  unresolvedCause: that Block's cause when not the work's (update.mjs resolveMerge: QUESTION_CAUSE for the conflict pass's Question, `outage` for a pass cut off)
 *  unresolved: string, why the merge Pendulum built from a send-back's conflict pass does not go out (worker.mjs,
 *              update.mjs resolveMerge): Blocked with it after the hard stops, as the work's, or as the provider's stop
 *              when `conflictPass` (the record of the last pass that worked on the conflict) was cut off (cutOffStop)
 *  lfsRefused: boolean, the refusal was Git LFS's (quota, storage, cap, pointers)
 *  lfsQuota:   boolean, that refusal was GitHub's Git LFS quota or storage (outbox.mjs errorKind "lfs-quota")
 *  lfsPlain:   string[], files .gitattributes routes to Git LFS but committed as plain blobs
 *  planNeeds:  string, why the plan needs another repository (one-repo.mjs planNeeds) or a host the stage's sandboxes
 *              do not allow (plan-hosts.mjs hostQuestion), or states a proof no stage here can run (proofs.mjs
 *              planQuestion): a Question, asked whether or not the run committed, before any other
 *              check but the hard stops
 *  sessionCap: string, sessionCapNote: the sandbox vendor's session cut this stage's wall clock; a time cap names it
 *  handoverRefused: string, why the worker's hand-over could not go out (handover.mjs handoverRefusedReason)
 *  ciChecks:   string[], the required checks (PENDULUM_CI_CHECKS): an unproven entry naming one as its `check` holds nothing (#811)
 *  answered:   string[], the ids of the entries a maintainer decision answered (proofs.mjs decidedEntries): unproven, they hold nothing
 *  handoverOnly: boolean, the run left a hand-over Pendulum accepted and nothing to push; it Blocks as the
 *              hand-over (`handoverOnly: true` on the result) only when the harness ended ok and the record is delivered
 *  handoverCarried: number|null, the open hand-over PR (`pendulum-handover/<issue>`) carrying that hand-over (#1181):
 *              the hand-over-only Block names it, for a person to merge, and carries it as `handoverCarried`
 *  parent:     boolean, a project's parent whose sub-issues have all closed: a run that delivered and found nothing left to
 *              commit asks whether the project is done (#1780; `whole: true` on the result); no review saw that, so Pendulum does not close it by itself
 *  projectLines: what its sub-issues left unfinished (project.mjs linesLeft)
 * Nothing here reads prose: the record is JSON the harness wrote (or answered with), the
 * rest are GitHub fields, exit codes and counts.
 * Returns {exit: 'delivered'|'question'|'blocked'|'waiting', reason}, a blocked one with its `cause` (BLOCK_CAUSES), a
 * waiting one (a base failure, #727) with `baseWait` and the `cause` its Block has when the wait cannot be recorded, plus `deniedHosts` when the worker Blocked on hosts its
 * sandbox denied (its exit record's, or its `unproven` entries': unprovenBlocked): the stage's backend turns them into the notice's fix (backend.mjs deniedFix);
 * likewise `missingSecrets`, the variables its shell lacked (worker-secrets.mjs missingSecretsFix).
 * A worker's reason and question are shortened on a word boundary (clip).
 */
export function decideExit({ harness, pr, commits = 0, validation, protectedHits = [], record = null, recordBasis = "", question, reviewUnaddressed = 0, pushRejected = "", pushCause = null, unresolved = "", unresolvedCause = null, conflictPass = null, lfsRefused = false, lfsQuota = false, lfsPlain = [], planNeeds = "", sessionCap = "", handoverRefused = "", handoverOnly = false, handoverCarried = null, ciChecks = [], answered = [], parent = false, projectLines = [] }) {
  // Git LFS first: the branch on GitHub lacks the work (a refused upload) or carries a binary LFS should hold.
  // GitHub's Git LFS quota or storage (the outbox's `lfs-quota` refusal) is a plan limit a person raises; any other LFS refusal is setup.
  if (lfsRefused) return { exit: "blocked", reason: pushRejected || "Git LFS refused the upload (quota or storage)", cause: lfsQuota ? "provider-quota" : "setup" };
  if (lfsPlain.length) return { exit: "blocked", reason: `committed as plain git blobs though .gitattributes routes them to Git LFS: ${lfsPlain.slice(0, 5).join(", ")}`, cause: "work" };
  // #1595: the Question a conflict pass asked is the owner's to answer, on any route.
  const asked = questionAsked(unresolved, unresolvedCause) ?? questionAsked(pushRejected, pushCause);
  if (asked) return asked;
  // Pendulum refused or GitHub rejected a push (outbox.mjs): what GitHub holds is not what was checked. Always Blocked.
  if (pushRejected) return { exit: "blocked", reason: /^push rejected/.test(pushRejected) ? pushRejected : `push refused: ${pushRejected}`, cause: Object.hasOwn(BLOCK_CAUSES, pushCause ?? "") ? pushCause : "work" };
  // A provider's refusal (usage.mjs providerRefusal) is never retried: it Blocks at once, naming the refusal.
  if (harness?.refusal) return { exit: "blocked", reason: refusalReason(harness.refusal), cause: refusalCause(harness.refusal) };
  // Two deaths, each named when the caller kept their records (`deaths`): the provider's stop only when every one was a
  // pass still cut off after its reruns (cutOffStop); one that died on its own (killed, out of memory) keeps it Pendulum's.
  if (harness?.died >= 2) {
    const deaths = Array.isArray(harness.deaths) ? harness.deaths : [];
    return { exit: "blocked", reason: `worker process died twice${deaths.length ? `: ${deaths.map(deathOf).join("; then ")}` : ""}`, cause: deaths.length >= 2 && deaths.every(cutOffStop) ? "outage" : "pendulum" };
  }
  // A pass still cut off by its provider or the network after its reruns is the provider's stop where, below, nothing
  // else carries the stage.
  const cutOff = cutOffStop(harness);
  // In a sandbox whose vendor session cut the stage's wall clock (sessionCapNote), the reason names that cap.
  // A cap the fix passes reached while their progress was unknown (`progressUnknown`, session.mjs validationLoop: no
  // decider for a red back by its folded lines) says so, and which red.
  const unknown = harness?.progressUnknown ? `; the fix passes went on with their progress unknown: ${harness.progressUnknown}` : "";
  if (harness?.timedOut) return { exit: "blocked", reason: `${sessionCap ? `time cap reached: ${sessionCap}` : "time cap reached"}${unknown}`, cause: "work" };
  if (harness?.budgetExceeded) return { exit: "blocked", reason: `dollar cap reached${unknown}`, cause: "max-usd" };
  if (unresolved) {
    // The pass that worked on the conflict was cut off after its reruns: what it left is the provider's stop, not the work's.
    const cut = cutOffStop(conflictPass);
    return cut ? { ...cut, reason: `${unresolved}; ${cut.reason}` } : { exit: "blocked", reason: unresolved, cause: Object.hasOwn(BLOCK_CAUSES, unresolvedCause ?? "") ? unresolvedCause : "work" };
  }
  if (protectedHits.length) return { exit: "blocked", reason: protectedReason(protectedHits), cause: "work" };
  // The worker's hand-over could not go out (handover.mjs handoverProblem, outbox.mjs handover).
  if (handoverRefused) return { exit: "blocked", reason: handoverRefused, cause: "work" };
  // The plan needs another repository, or a proof no stage here can run: the owner decides, so no commit (the plan-time stop) is no Block.
  if (planNeeds) return { exit: "question", reason: planNeeds };
  if (!pr?.exists) {
    // A worker that stopped because the sandbox denied a host it needs, or its shell lacked a secret: its own reason and
    // the names, not the missing commits.
    if (record?.exit === "blocked" && (record.deniedHosts?.length || record.missingSecrets?.length)) return workerBlocked(record, ciChecks, answered);
    // Nothing to push but a hand-over, from a harness that ended well and a worker that says it delivered: no
    // PR can hold it, so it waits on the issue for a person (the owner's trust stance: Pendulum never pushes a protected
    // path), a setting and not the work. A worker's own Block or Question, and a failed harness, keep their exits.
    if (commits === 0 && handoverOnly && harness?.ok && record?.exit === "delivered") return { exit: "blocked", reason: `the whole change is a hand-over of files on protected paths, which Pendulum never pushes: ${handoverCarried ? `open PR #${handoverCarried} carries it, for a person to merge` : "a person applies it with `pendulum handover`, as Pendulum's hand-over comment on this issue says"}`, cause: "setup", handoverOnly: true, ...(handoverCarried ? { handoverCarried } : {}) };
    if (commits === 0) {
      // A worker that stopped on purpose before any commit: its own Block or Question, with the reason it gave. A record
      // Pendulum filled in because the ask could not run or got no record (recordBasis "none" or CUT_OFF_BASIS) is not the worker's.
      const own = record && recordBasis !== "none" && recordBasis !== CUT_OFF_BASIS;
      if (own && record.exit === "blocked" && record.reason) return workerBlocked(record, ciChecks, answered);
      if (own && record.exit === "question") return openQuestion(record);
      // Whatever it could not prove holds the project first, as it holds a pull request (#792). An entry a required check
      // runs is named instead: no merge waits for that check here, so whoever closes the project looks at it.
      if (parent && own && harness?.ok && record.exit === "delivered") {
        return unprovenBlocked(record, ciChecks, answered) ?? wholeQuestion(record, answered, projectLines);
      }
      if (cutOff && !harness.ok) return { ...cutOff, reason: `worker ended without commits: ${cutOff.reason}` };
      if (record?.exit === "blocked" && recordBasis === CUT_OFF_BASIS) return { exit: "blocked", reason: `worker ended without commits: ${record.reason}`, cause: "outage" };
      const why = harness?.error ? `worker ended without commits: ${harness.error}` : "worker ended without commits or a PR";
      return { exit: "blocked", reason: record?.exit === "blocked" && !own && record.reason ? `${why}; ${clip(record.reason)}` : why, cause: "pendulum" };
    }
    return { exit: "blocked", reason: "no PR could be opened for the branch", cause: "pendulum" };
  }
  if (validation && !validation.green) {
    // Every failing job fails the same way on the default branch (reds.mjs): the base's, not this change's. The stage ends
    // waiting for those jobs to pass there (#727: a time-varying check fails the world, not a commit), not Blocked; the
    // caller records the wait (base-wait.mjs) and Blocks only when it cannot (base-wait.mjs baseWaitBlock). A red read
    // as the default branch's is never the work's (#1103): with nothing to wait for there, the Block is Pendulum's.
    // The worker's own Question, and unproven entries (#792), hold first: a wait marks the PR ready and hands it to
    // review once the base moves on, past that record (#1103: every stage that runs the commands can meet the default
    // branch's red, so a worker that stopped to ask would never be answered). So does its own Block when its record
    // names a cause a person must act on (selfStopped: a denied host, a missing secret, a question, a split past
    // max_parts) or entries it holds on. A Block that names none yields (#1141): Pendulum's own run of the red commands
    // on the default branch decides, never the worker's account of the red, so a red that run shares waits.
    if (validation.baseFailure) {
      if (!validation.baseWait) return { exit: "blocked", reason: `${validation.baseFailure}; Pendulum's Block, not the work's: it has no job to wait for there`, cause: "pendulum" };
      const yields = selfStopped(record) && !heldUnproven(record, ciChecks, answered).length;
      const own = record?.exit === "blocked" ? (yields ? null : workerBlocked(record, ciChecks, answered)) : (unprovenBlocked(record, ciChecks, answered) ?? ((question !== undefined ? question : record?.exit === "question") ? openQuestion(record) : null));
      const set = yields ? `; the worker's own Block, which names no cause a person must act on, yields to it: ${clip(record.reason || "no reason given")}` : "";
      return own ?? { exit: "waiting", reason: `${validation.baseFailure}${set}`, baseWait: validation.baseWait };
    }
    // A required job GitHub never started (triage.mjs notStartedJobs): infrastructure, Blocked quoting GitHub's annotation.
    if (validation.notStarted) return { exit: "blocked", reason: validation.notStarted, cause: "outage" };
    // A wait that ended with no required check failed (triage.mjs checksNotStarted): no red at all, so never "validation red".
    // Its cause is the wait's own when it has one (a run that ended startup_failure: outage), else Pendulum's.
    // `commands`: the repository's own install command made it (session.mjs validationLoop), so its Block records the
    // command settings' digest and Pendulum resumes it once they change (commands-resume.mjs blockCommands).
    if (validation.stuck) return { exit: "blocked", reason: validation.stuck, cause: Object.hasOwn(BLOCK_CAUSES, validation.stuckCause ?? "") ? validation.stuckCause : "pendulum", ...(validation.stuckCommands ? { commands: true } : {}) };
    // A fix pass that committed nothing left the same red (session.mjs unchangedBlock): said as such, never a second red.
    // A failed command's whole output, kept in the stage's usage directory (checkout.mjs keepOutput), is named in the Block.
    const whole = validation.kept?.length ? `; whole output: ${validation.kept.join(", ")}` : "";
    if (validation.unchanged) return { exit: "blocked", reason: `${validation.unchanged.reason}${whole}`, cause: validation.unchanged.cause };
    // A fix pass kept toolchain changes its scope does not reach (fixScopeRefused): nothing of it was pushed.
    // Its cause is `pendulum` or `outage` when the fence check gave no answer on every file still refused (scopeCause).
    if (validation.scope) return { exit: "blocked", reason: validation.scope, cause: Object.hasOwn(BLOCK_CAUSES, validation.scopeCause ?? "") ? validation.scopeCause : "work" };
    // A fresh worker pass ran after a fix pass that changed nothing, and its commit is red too: both attempts named.
    const fresh = validation.freshPass ? `; a fresh worker pass followed the fix pass that changed nothing on ${String(validation.freshPass).slice(0, 7)}` : "";
    const red = validation.stalled
      ? `validation red on Pendulum's pass ${validation.passes}${validation.command ? ` (${validation.command})` : ""}: ${validation.stalled}${fresh}`
      : `validation red after Pendulum's ${["first", "second", "third"][Math.min(Math.max(validation.passes, 1), 3) - 1]} pass${validation.command ? ` (${validation.command})` : ""}${fresh}`;
    // The last red's triage read it as a flake and GitHub refused the rerun (triage.mjs refusedRerunText): said, with the remedy.
    // A progress judgement the decider could not make is Pendulum's (or its vendor's outage), never the work's.
    // The fix pass for this red died (exitValidation `fixDied`): the red stands unfixed, and the stop is the death's, the
    // provider's when it was a pass still cut off after its reruns, else Pendulum's as any death is.
    if (validation.fixDied) return { exit: "blocked", reason: `${red}; its fix pass did not finish: ${deathOf(validation.fixDied)}${whole}`, cause: cutOffStop(validation.fixDied) ? "outage" : "pendulum" };
    // A red triage read as a flake whose rerun GitHub refused was never shown to be the change's (#1103): its Block is
    // the refusal's (`triageRefusedCause`, triage.mjs refusedRerunCause: `setup` or `outage`), Pendulum's when none was given.
    const refused = validation.triageRefused ? (Object.hasOwn(BLOCK_CAUSES, validation.triageRefusedCause ?? "") ? validation.triageRefusedCause : "pendulum") : "work";
    const cause = validation.stalled && Object.hasOwn(BLOCK_CAUSES, validation.stalledCause ?? "") ? validation.stalledCause : refused;
    // `unjudged`: the fix pass's progress got no judgement (session.mjs validationLoop), which another version of
    // Pendulum resumes (reconcile.mjs ownResume).
    return { exit: "blocked", reason: `${validation.triageRefused ? `${red}; ${validation.triageRefused}` : red}${whole}`, cause, ...(validation.stalled && validation.stalledUnjudged === true && !validation.triageRefused && cause === "pendulum" ? { unjudged: true } : {}) };
  }
  // No exit record because the pass it would be asked after was cut off (session.mjs exitRecord): the provider's stop,
  // findings it left open included.
  if (record?.exit === "blocked" && recordBasis === CUT_OFF_BASIS) return { exit: "blocked", reason: record.reason, cause: "outage" };
  const open = question !== undefined ? question : record?.exit === "question";
  // A Question the answer pass raised stands with findings still open: it carries them to a maintainer. Otherwise
  // `findingsOpen`: the review stage gives them another answer round within its bound before this Block stands.
  if (reviewUnaddressed > 0 && !open) return { exit: "blocked", reason: `${reviewUnaddressed} reviewer finding(s) still open after the answer pass`, cause: "work", findingsOpen: true };
  if (record?.exit === "blocked") return workerBlocked(record, ciChecks, answered);
  // An exit naming acceptance entries it could not prove (unprovenOf) holds before review and merge (#792), a Question's too.
  const unproven = unprovenBlocked(record, ciChecks, answered);
  if (unproven) return unproven;
  if (open) return openQuestion(record);
  if (harness && !harness.ok) return cutOff ?? { exit: "blocked", reason: harness.error || "harness reported an error", cause: "pendulum" };
  return { exit: "delivered", reason: "" };
}

export const EXITS = ["delivered", "question", "blocked"];

/**
 * Whether a job's dollar cap is spent: max_usd set and the runs' known dollars at or past it (no cap when max_usd is 0).
 * A run of unknown cost adds nothing here: the stage goes on (sumSpend).
 */
export const capReached = (maxUsd, records) => maxUsd > 0 && sumSpend(records).usd >= maxUsd;


/**
 * The exit line's dollars: the known figure and what it is (usage.mjs billingText on the record's `usdByBilling`: billed
 * API spend bare, else its kind's words (usage.mjs BILLING_WORDS), each part of a mix), with
 * "plus N runs of unknown cost" and why (usage.mjs UNKNOWN_WHY) when the stage has runs of unknown cost; "unknown" with
 * why when nothing was reported. Never a number for what was not reported.
 */
export const usdText = (usage) => {
  const n = unknownRuns(usage);
  const why = n ? ` (${(unknownOf([usage]).usdUnknownWhy || []).map((w) => UNKNOWN_WHY[w]).join("; ")})` : "";
  if (typeof usage?.usd !== "number") return `${unknownAlone(n)}${why}`;
  const parts = billingText(usage.usd, usage.usdByBilling, { fmt: (v) => String(Math.round(v * 1e6) / 1e6), unit: 1e-6 });
  return `${usage.usd}${parts}${usage.workerKeyUsd > 0 ? `; harness ${usage.harnessUsd ?? "unknown"}, worker key ${usage.workerKeyUsd}` : ""}${unknownText(n)}${why}`;
};

/** Copilot's own units beside the dollars on the progress line: "; 3 premium requests, 41.2 AI credits"; "" for others. */
export function copilotCount(usage) {
  if (typeof usage?.premiumRequests !== "number" && typeof usage?.aiCredits !== "number") return "";
  const parts = [];
  if (typeof usage.premiumRequests === "number") parts.push(`${usage.premiumRequests} premium request${usage.premiumRequests === 1 ? "" : "s"}`);
  if (typeof usage.aiCredits === "number") parts.push(`${usage.aiCredits} AI credits`);
  return `; ${parts.join(", ")}`;
}

/**
 * " (work-1 7.90, validation-fix-1 unknown, fix-2 0.30 plus unknown)": each harness pass's cost by its label, for the
 * exit line: its known dollars, "unknown" for a pass that reported none, "plus unknown" for one that reported part
 * (usage.mjs UNKNOWN_WHY); empty with one pass or none. A pass that never ran (`noRun`) and the stage's decision record
 * (harness.mjs keepDecision) are no pass here: the decisions' spend is in the total only.
 */
export function costByPhase(records) {
  const one = (r) => {
    const known = typeof r.usd === "number" && Number.isFinite(r.usd);
    if (!unknownRuns(r)) return known ? r.usd.toFixed(2) : null;
    return known ? `${r.usd.toFixed(2)} plus unknown` : "unknown";
  };
  const parts = (records || []).filter((r) => r && !r.decision && !r.noRun && r.label && one(r) !== null).map((r) => `${r.label} ${one(r)}`);
  return parts.length > 1 ? ` (${parts.join(", ")})` : "";
}

/**
 * What a running harness is doing, from its own event stream (Claude stream-json, Codex JSONL,
 * Copilot JSON): turns, tool calls, sub-agents started and finished, tokens, the last event's
 * time. Pure: feed(line) per stdout line, snapshot() at any time. The one line this renders is
 * the progress comment's status while the harness runs, so a reader needs no log. Claude and Codex
 * report a resumed session's running total: since(session, prior) names the total it had already
 * reported, so the line shows the pass's own share (as runHarness counts it). open() counts the command items the
 * stream shows started and not yet ended (a Claude tool call or background task, a Codex command or MCP call, a Copilot
 * tool execution): what a silent harness has in flight. passStart() and passEnd() mark a pass of the run starting and
 * ending, whatever its stream said: a rerun under the same tracker (runHarness's reruns) is running again, with no cost
 * yet, and a pass killed before its result line has ended all the same. A Claude turn whose `result` leaves background
 * work of its own running has not ended the pass (#920): the session stays open on it (harness.mjs, #440) and wakes when
 * it finishes, so the snapshot says `waiting` and names it (`waitingOn`) until the next turn or the pass's end. Its
 * background work is Claude Code's last live set of tasks (`background_tasks_changed`), else the tasks started in the
 * background, or moved there, with no notification yet, as harness.mjs decides it. feed(line) returns true when the line
 * ends a tool call (a Claude tool result, a Codex command, file change, MCP or web search item completed, a Copilot tool
 * execution complete): the event the hand-off's read of $PENDULUM_OUT runs on (session.mjs liveActivity, #1203).
 */
export function harnessActivity(now = () => Date.now()) {
  const s = { startedAt: now(), lastEventAt: null, events: 0, turns: 0, toolCalls: 0, toolsEnded: 0, lastTool: null, subagents: new Map(), tokens: { input: 0, output: 0, written: 0 }, usd: null, ended: false, waiting: false, live: null, lastText: "" };
  // The session's own background work still running (#920): Claude Code's live set, else the backgrounded tasks unnotified.
  const background = () => {
    const t = now();
    const of = (id, description, kind) => {
      const a = s.subagents.get(id);
      return { description: brief(description ?? a?.description), kind, minutes: a ? Math.round((t - a.startedAt) / 60000) : null };
    };
    if (s.live) return s.live.filter((x) => x?.task_type === "local_bash" || x?.task_type === "local_agent").map((x) => (x.task_type === "local_bash" ? of(x.task_id, s.subagents.get(x.task_id)?.description ?? commandWords(x.description), "command") : of(x.task_id, x.description, "agent")));
    return [...s.subagents.entries()].filter(([, a]) => a.backgrounded && !a.done).map(([id, a]) => of(id, a.description, a.kind));
  };
  // Each resumed session's prior total; for Codex, the one the current pass's first turn.completed is counted from.
  const priors = new Map();
  // The command items started and not yet ended, by id.
  const open = new Set();
  // Each Bash tool call's words (its own description, else commandWords), by its id: its background task's words.
  const toolWords = new Map();
  let base = null;
  // The running total the current Codex pass last reported.
  let seen = null;
  // The Claude Code that runs, as its stream's init line names it (usage.mjs claudeRunningTotals).
  let claudeVersion = null;
  const brief = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const feed = (line) => {
    const t = String(line || "").trim();
    if (!t.startsWith("{")) return;
    let e;
    try {
      e = JSON.parse(t);
    } catch {
      return;
    }
    s.events += 1;
    s.lastEventAt = now();
    let toolEnded = false;
    if (e.type === "system" && e.subtype === "init" && typeof e.claude_code_version === "string") claudeVersion = e.claude_code_version;
    // Where Claude Code's key came from (usage.mjs passBilling): what the line's dollars are.
    if (e.type === "system" && e.subtype === "init" && typeof e.apiKeySource === "string" && e.apiKeySource.length <= 60) s.apiKeySource = e.apiKeySource;
    // A subscription's rate-limit windows, which Claude Code reports on a claude.ai login only (usage.mjs parseClaude).
    if (e.type === "rate_limit_event") s.planLimits = true;
    // Paid extra usage past the plan's limit: the pass's billing is unknown (usage.mjs passBilling).
    if (e.type === "rate_limit_event" && e.rate_limit_info?.isUsingOverage === true) s.overage = true;
    // Claude
    // The session's turn after a wait: its background work woke it.
    if (s.waiting && !e.parent_tool_use_id && (e.type === "assistant" || e.type === "user" || (e.type === "system" && e.subtype === "task_notification"))) s.waiting = false;
    if (e.type === "assistant" && e.message) {
      if (!e.parent_tool_use_id) s.turns += 1;
      for (const c of e.message.content || []) {
        if (c.type === "tool_use") {
          s.toolCalls += 1;
          if (c.id) open.add(c.id);
          const words = c.name === "Bash" && c.input?.command ? (brief(c.input.description) || commandWords(c.input.command)) : null;
          if (words && c.id) toolWords.set(c.id, words);
          s.lastTool = words ? `Bash: ${words}` : c.input?.description ? `${c.name}: ${brief(c.input.description)}` : c.name;
        } else if (c.type === "text" && c.text) s.lastText = brief(c.text);
      }
      const u = e.message.usage;
      if (u) {
        s.tokens.input += (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        s.tokens.output += u.output_tokens || 0;
        s.tokens.written += u.cache_creation_input_tokens || 0;
      }
    } else if (e.type === "user" && Array.isArray(e.message?.content)) {
      for (const c of e.message.content) {
        if (c?.type !== "tool_result") continue;
        open.delete(c.tool_use_id);
        toolEnded = true;
      }
    } else if (e.type === "system" && e.subtype === "background_tasks_changed" && Array.isArray(e.tasks)) {
      s.live = e.tasks;
    } else if (e.type === "system" && e.subtype === "task_updated" && e.patch?.is_backgrounded === true && s.subagents.has(e.task_id)) {
      s.subagents.get(e.task_id).backgrounded = true;
    } else if (e.type === "system" && e.subtype === "task_started" && e.task_id) {
      const words = e.task_type === "local_bash" ? (toolWords.get(e.tool_use_id) ?? commandWords(e.description)) : brief(e.description);
      s.subagents.set(e.task_id, { description: words, type: e.subagent_type || e.task_type || "agent", kind: e.task_type === "local_bash" ? "command" : "agent", backgrounded: e.is_backgrounded === true, startedAt: now(), done: false });
    } else if (e.type === "system" && e.subtype === "task_notification" && e.task_id) {
      const a = s.subagents.get(e.task_id);
      if (a) {
        a.done = true;
        a.status = e.status || "completed";
        a.endedAt = now();
      }
    } else if (e.type === "result") {
      // A turn's end with background work running is a wait, not the pass's end (#920).
      s.waiting = background().length > 0;
      s.ended = !s.waiting;
      open.clear();
      // A total below the prior one is not a running total (usage.mjs sinceSession): as reported. Unknown, as the usage
      // record has it: a resumed total from a Claude Code before 2.1.277, or a crashed result's zeroed cost.
      const prior = priors.get(e.session_id)?.usd;
      const resumedOld = typeof prior === "number" && !claudeRunningTotals(claudeVersion);
      const zeroed = e.total_cost_usd === 0 && (e.is_error === true || (e.subtype && e.subtype !== "success")) && (s.tokens.input > 0 || s.tokens.output > 0);
      if (typeof e.total_cost_usd === "number" && !resumedOld && !zeroed) s.usd = typeof prior === "number" && e.total_cost_usd >= prior ? e.total_cost_usd - prior : e.total_cost_usd;
    }
    // Codex: input_tokens already includes the cached and written parts and output_tokens the reasoning part.
    // Each turn.completed carries the thread's running total: counted from the pass's last one, else the prior total.
    else if (e.type === "thread.started") {
      base = priors.get(e.thread_id) ?? null;
      seen = null;
    } else if (e.type === "turn.started") s.turns += 1;
    else if (e.type === "turn.completed" && e.usage && ["input_tokens", "output_tokens", "cache_write_input_tokens"].some((k) => typeof e.usage[k] === "number")) {
      const from = seen ?? base;
      // A count the event does not report keeps its value before it.
      const field = { input: "input_tokens", output: "output_tokens", written: "cache_write_input_tokens" };
      const total = Object.fromEntries(Object.entries(field).map(([k, f]) => [k, typeof e.usage[f] === "number" ? e.usage[f] : (from?.[k] ?? 0)]));
      for (const k of ["input", "output", "written"]) s.tokens[k] += Math.max(0, total[k] - (from?.[k] ?? 0));
      seen = total;
    } else if (e.type === "item.started" && e.item) {
      s.toolCalls += 1;
      s.lastTool = e.item.type === "command_execution" && e.item.command ? `command: ${commandWords(e.item.command)}` : e.item.type || "item";
      if (e.item.id && (e.item.type === "command_execution" || e.item.type === "mcp_tool_call")) open.add(e.item.id);
    } else if (e.type === "item.completed" && e.item) {
      open.delete(e.item.id);
      toolEnded = CODEX_TOOL_ITEMS.has(e.item.type);
      if (e.item.type === "agent_message" && e.item.text) s.lastText = brief(e.item.text);
    }
    // Copilot
    else if (e.type === "tool.execution_start" && e.data?.toolCallId) {
      s.toolCalls += 1;
      const command = e.data.arguments?.command;
      s.lastTool = typeof command === "string" ? `command: ${commandWords(command)}` : e.data.toolName || "tool";
      open.add(e.data.toolCallId);
    }
    else if (e.type === "tool.execution_complete" && e.data) {
      open.delete(e.data.toolCallId);
      toolEnded = true;
    }
    if (toolEnded) s.toolsEnded += 1;
    return toolEnded;
  };
  const snapshot = () => {
    const t = now();
    const all = [...s.subagents.values()];
    const active = all.filter((a) => !a.done && a.kind !== "command").map((a) => ({ ...a, minutes: Math.round((t - a.startedAt) / 60000) }));
    const done = all.filter((a) => a.done && a.kind !== "command").length;
    const commands = all.filter((a) => !a.done && a.kind === "command").length;
    return { elapsedMin: Math.round((t - s.startedAt) / 60000), idleMin: s.lastEventAt ? Math.round((t - s.lastEventAt) / 60000) : null, events: s.events, turns: s.turns, toolCalls: s.toolCalls, toolsEnded: s.toolsEnded, lastTool: s.lastTool, lastText: s.lastText, subagentsActive: active, subagentsDone: done, backgroundCommands: commands, tokens: { ...s.tokens }, usd: s.usd, ended: s.ended, waiting: s.waiting, waitingOn: s.waiting ? background() : [], ...(s.apiKeySource ? { apiKeySource: s.apiKeySource } : {}), ...(s.planLimits ? { planLimits: true } : {}), ...(s.overage ? { overage: true } : {}) };
  };
  const since = (thread, prior) => {
    if (thread && prior) priors.set(thread, { input: prior.tokens?.input ?? 0, output: prior.tokens?.output ?? 0, written: prior.tokens?.written ?? 0, usd: prior.usd ?? null });
  };
  // A background shell's tool call ends at its launch, so its task counts; a sub-agent's task is its open tool call already.
  const passStart = () => {
    s.ended = false;
    s.waiting = false;
    s.usd = null;
  };
  const passEnd = () => {
    s.ended = true;
    s.waiting = false;
    open.clear();
  };
  return { feed, snapshot, since, passStart, passEnd, open: () => open.size + [...s.subagents.values()].filter((a) => !a.done && a.kind === "command").length };
}

/** The Codex items that are a tool call (harnessActivity): its others are the agent's own words, reasoning and errors. */
const CODEX_TOOL_ITEMS = new Set(["command_execution", "file_change", "mcp_tool_call", "collab_tool_call", "web_search"]);

/** What a waiting pass waits on (harnessActivity `waitingOn`): each piece of background work, its words and minutes. */
export function waitingText(snap) {
  const on = snap?.waitingOn ?? [];
  if (!on.length) return "its background work";
  return on.map((b) => `${b.kind === "command" ? (b.description || "a command") : `sub-agent${b.description ? ` ${b.description}` : ""}`}${b.minutes === null ? "" : ` · ${b.minutes} min`}`).join("; ");
}

/**
 * The status line for a running or finished harness, from a snapshot. `billing`: the stage credential's (usage.mjs
 * BILLING), which says what the line's dollars are (passBilling: a Claude pass that reports an API key is billed).
 */
export function activityLine(snap, { harness = "harness", model = null, label = "working", billing = null } = {}) {
  const who = `${harness}${model ? ` (${model})` : ""}`;
  if (!snap.events) return `${who} started ${snap.elapsedMin} min ago; no event from it yet`;
  const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
  const agents = snap.subagentsActive.length ? `; sub-agents ${snap.subagentsActive.length} active (${snap.subagentsActive.map((a) => `${a.type}: ${a.description || "?"}, ${a.minutes} min`).join("; ")})${snap.subagentsDone ? `, ${snap.subagentsDone} done` : ""}` : snap.subagentsDone ? `; sub-agents ${snap.subagentsDone} done` : "";
  const bg = snap.backgroundCommands ? `; ${snap.backgroundCommands} background command${snap.backgroundCommands > 1 ? "s" : ""} running` : "";
  const last = snap.ended ? "ended" : snap.waiting ? `turn ended, waiting on ${waitingText(snap)}` : snap.idleMin === null ? "" : snap.idleMin === 0 ? "active now" : `last event ${snap.idleMin} min ago`;
  // What the pass's dollars are, as its record will say when it ends (usage.mjs passBilling); none before the stage reads its credential.
  const kind = billing ? passBilling(billing, { harness, apiKeySource: snap.apiKeySource, planLimits: snap.planLimits === true, overage: snap.overage === true }) : null;
  const cost = snap.usd !== null ? `, $${snap.usd.toFixed(2)}${kind && kind !== "api" ? ` ${BILLING_WORDS[kind]}` : ""}` : "";
  return `${who} ${snap.ended ? "finished" : label}: ${snap.elapsedMin} min, ${snap.turns} turns, ${snap.toolCalls} tool calls${agents}${bg}; ${last}; ${k(snap.tokens.input)} tokens in, ${k(snap.tokens.output)} out${cost}${snap.lastTool ? `; last tool ${snap.lastTool}` : ""}`;
}

/**
 * A check run as finished once GitHub gave it a conclusion, whatever its `status` says: GitHub has listed a check run
 * `in_progress` with its `conclusion` and `completed_at` set after its workflow run completed. Unchanged otherwise.
 */
export const settledRun = (r) => (r && r.status !== "completed" && r.conclusion != null ? { ...r, status: "completed" } : r);

/**
 * Whether check run `a` is newer than `b`: the later start, a run not yet started (no `started_at`, queued) newer than
 * any started one, and on the same start the higher id.
 */
const newerRun = (a, b) => {
  const at = a.started_at || "\uffff", bt = b.started_at || "\uffff";
  return at > bt || (at === bt && (a.id ?? 0) > (b.id ?? 0));
};

/**
 * The latest check run of each name (a re-run, or a newer workflow run on the same head, supersedes), by name, in
 * any order of `checkRuns`, each as settledRun reads it.
 */
export const latestByName = (checkRuns) => new Map([...newestByName(checkRuns)].map(([name, r]) => [name, settledRun(r)]));
const newestByName = (checkRuns) => {
  const latest = new Map();
  for (const r of checkRuns || []) {
    const have = latest.get(r.name);
    if (!have || newerRun(r, have)) latest.set(r.name, r);
  }
  return latest;
};
/** The latest check run of each name among `checkRuns` (latestByName), in their order, each as settledRun reads it. */
export const latestRuns = (checkRuns) => {
  const latest = new Set(newestByName(checkRuns).values());
  return (checkRuns || []).filter((r) => latest.has(r)).map(settledRun);
};

/**
 * Required checks on a head, from the check-runs GitHub lists for it:
 *   { done, green, missing: [name], failed: [{name, conclusion, id}], pending: [name] }
 * Only the latest run of each name counts (a re-run supersedes). A check with no run yet is
 * missing, not red: the caller decides how long to wait for it.
 */
export function evaluateChecks(names, checkRuns) {
  const latest = latestByName(checkRuns);
  const out = { done: true, green: true, missing: [], failed: [], pending: [] };
  for (const name of names) {
    const r = latest.get(name);
    if (!r) {
      out.missing.push(name);
      out.done = false;
      continue;
    }
    if (r.status !== "completed") {
      out.pending.push(name);
      out.done = false;
      continue;
    }
    if (!["success", "neutral", "skipped"].includes(r.conclusion)) out.failed.push({ name, conclusion: r.conclusion, id: r.id });
  }
  if (out.failed.length) out.green = false;
  if (!out.done) out.green = false;
  return out;
}

/**
 * The checks wait's line in the job log every ten minutes (session.mjs validationLoop): the required checks still
 * running (`pending`) and those with no run yet. While any check run or commit status on the head is still going (its
 * workflow run, such as an aggregate's upstream jobs, may still report them), those read `not reported yet`; with
 * nothing going on the head, `missing`. `state`: evaluateChecks's; `runs`: the head's check runs as awaitChecks read them.
 */
export function checksWaitLine(sha, state, runs, min) {
  const going = (runs || []).some((r) => r.status !== "completed");
  const missing = state.missing.join(", ") || "none";
  return `checks on ${String(sha).slice(0, 7)} after ${min} min: pending ${state.pending.join(", ") || "none"}, ${going && state.missing.length ? `not reported yet ${missing} (runs on the head still going)` : `missing ${missing}`}`;
}

/**
 * The harness's exit record: the first JSON object in `text` (a file the task card names, or
 * the harness's answer to EXIT_PROMPT) with `exit` in EXITS. `questions` and `reason` are
 * normalized to strings; a blocked record's `deniedHosts` keeps host names only (deniedHostsOf), its `missingSecrets`
 * environment variable names only (worker-secrets.mjs missingSecretsOf); any record's `unproven` is unprovenOf's; `delivers`,
 * the plan item ids the stage claims (ledger.mjs), strings only, present only when the record names the list. Null when there is
 * no such object: the caller then asks the harness.
 */
export function parseExitRecord(text) {
  const s = String(text || "");
  for (let start = s.indexOf("{"); start !== -1; start = s.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < s.length; i += 1) {
      const c = s[i];
      if (inString) {
        if (c === "\\") i += 1;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === "{") depth += 1;
      else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          let v;
          try {
            v = JSON.parse(s.slice(start, i + 1));
          } catch {
            break;
          }
          if (v && typeof v === "object" && EXITS.includes(v.exit)) {
            const text = (q) => (typeof q === "string" ? q : q?.question ?? q?.item ?? JSON.stringify(q));
            const items = (Array.isArray(v.questions) ? v.questions : []).filter((q) => text(q));
            const questions = items.map(text);
            // The plan items this stage's PR delivers (ledger.mjs planExit checks them against the plan ledger).
            const delivers = Array.isArray(v.delivers) ? v.delivers.filter((d) => typeof d === "string").map((d) => d.trim()).filter(Boolean) : null;
            // A question exit's questions that name no test of the Question rule (questionFounded); none at all is one.
            const unfounded = v.exit === "question" ? (items.length ? items.filter((q) => !questionFounded(q)).map(text) : [typeof v.reason === "string" && v.reason ? v.reason : "a question exit with no question"]) : [];
            // A Block's hosts the sandbox denied (deniedHostsOf: host names only), which the Blocked notice names.
            const deniedHosts = v.exit === "blocked" ? deniedHostsOf(v.deniedHosts) : [];
            // A Block's variables the worker's shell lacked (missingSecretsOf: names only), which the notice names.
            const missingSecrets = v.exit === "blocked" ? missingSecretsOf(v.missingSecrets) : [];
            // The acceptance entries the worker could not prove through their stated path (unprovenOf: fails closed).
            const unproven = unprovenOf(v.unproven);
            // A Block's count of PRs the plan needs past max_parts (pendulum-implement-split): a stop by design, never retried.
            const partsNeeded = v.exit === "blocked" && Number.isSafeInteger(v.partsNeeded) && v.partsNeeded > 0 ? v.partsNeeded : 0;
            return { exit: v.exit, reason: typeof v.reason === "string" ? v.reason : "", questions, ...(delivers ? { delivers } : {}), ...(unfounded.length ? { unfounded } : {}), ...(deniedHosts.length ? { deniedHosts } : {}), ...(missingSecrets.length ? { missingSecrets } : {}), ...(unproven.length ? { unproven } : {}), ...(partsNeeded ? { partsNeeded } : {}) };
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * The four tests of pendulum-objective-plan's Question rule: the choice changes or removes an existing public contract (a use
 * that works on the base commit breaks or behaves differently), contradicts a decision recorded in the issue, grants
 * new access (a permission, a credential, a newly exposed service), or leaves part of what an acceptance entry's words
 * ask undelivered when the Objective closes (#1731). Any other addition that leaves every existing use working, and a
 * reversible choice the issue leaves open, meet none.
 */
export const QUESTION_TESTS = ["contract", "decision", "access", "entry"];

/** One exit-record question in the shape QUESTION_SHAPE names: a test from QUESTION_TESTS and what it changes. */
export const questionFounded = (q) =>
  !!q && typeof q === "object" && QUESTION_TESTS.includes(q.test) && typeof q.existing === "string" && q.existing.trim().length > 0 && typeof q.question === "string" && q.question.trim().length > 0;

const QUESTION_SHAPE = '{"question": "the question a human must answer, verbatim", "test": "contract" | "decision" | "access" | "entry", "existing": "the existing contract it changes or removes, the recorded decision it contradicts, the access it grants, or the acceptance entry\'s words that are not delivered"}';

/** What Pendulum asks a harness that left no exit record (resumed in its own session where it can). */
export const EXIT_PROMPT = `Reply with only one JSON object and nothing else: {"exit": "delivered" | "question" | "blocked", "questions": [${QUESTION_SHAPE}], "reason": "why you are blocked, else empty", "deniedHosts": ["each host the sandbox denied that blocked you"], "missingSecrets": ["each environment variable your shell lacked that blocked you"], "unproven": [{"entry": "each acceptance entry you could not prove through its stated path", "command": "its proof command", "why": "denied-host" | "sandbox" | "other", "hosts": ["each host the sandbox denied"], "check": "the required check that runs its command, if one does", "error": "the line its command failed with, verbatim"}], "delivers": ["the id of each plan item (plan.json) this PR delivers"], "partsNeeded": <the number of PRs the plan needs>}. "question" means an assumption in your plan still needs a human decision; "blocked" means you stopped short of the acceptance; otherwise "delivered". Leave out "deniedHosts" unless the sandbox denying a host is why you are blocked, "missingSecrets" unless a secret or API key missing from your shell is, "unproven" unless an acceptance entry's proof did not run, "partsNeeded" unless the plan needs more PRs than max_parts allows; "delivers" names only the items this PR's commits deliver, never one a merged PR delivered.`;

/** The questions of a question exit that already name a test of the Question rule: they stand whatever the check says. */
export const standingQuestions = (record) => (record?.questions || []).filter((q) => !(record.unfounded || []).includes(q));

/**
 * What Pendulum asks a harness whose question exit names no test for some questions (parseExitRecord `unfounded`),
 * once, resumed in its own session where it can: keep each that meets a test, record the rest as assumptions. The
 * record's questions that already name a test (standingQuestions) are listed as staying. With `file`, the session
 * that runs `pendulum deliver` itself writes the new record to exit.json and runs deliver again.
 */
export function questionCheckPrompt(record, { file = false } = {}) {
  const line = (q, i) => `${i + 1}. ${String(q).replace(/\s+/g, " ").slice(0, 500)}`;
  const list = (record.unfounded || []).map(line).join("\n");
  const standing = standingQuestions(record);
  const stays = standing.length ? `\n\nThese questions already name a test and stay in the record as raised; keep their QUESTION: markers and include each unchanged in "questions":\n${standing.map(line).join("\n")}` : "";
  return `Your exit record raises a Question without naming which test of the Question rule it meets:\n${list}${stays}\n\nA Question stands only when the choice changes or removes an existing public contract, so that a use that works on the base commit breaks or behaves differently ("contract"), contradicts a decision recorded in the issue ("decision"), grants new access: a permission, a credential, a service reachable from outside that was not ("access"), or leaves part of what an acceptance entry's words ask undelivered when the Objective closes ("entry": a choice of how the entry is met is not one). Any other addition that leaves every existing use working (a new command, endpoint, export, file or optional field) is an assumption, and so is a reversible choice the issue leaves open. For each question in the first list: if it meets a test, keep it and name the existing contract, the decision, the access or the entry's words that are not delivered; otherwise drop its QUESTION: marker in $PENDULUM_OUT/pr.md and $PENDULUM_OUT/plan.md, so it reads as a recorded assumption. Change no code${file ? "" : " and run nothing else"}. Then ${file ? "write $PENDULUM_OUT/exit.json as" : "reply with"} only one JSON object and nothing else: {"exit": "delivered" | "question", "questions": [${QUESTION_SHAPE}], "reason": ""}, "delivered" only when no question is left${standing.length ? ' (the questions that stay make it "question")' : ""}.`;
}

/**
 * The exit record after the question check: `again` is the check's parsed answer. Null when the answer is not a
 * delivered or question record, so the Question stands as raised. Questions that already named a test stay whatever
 * the answer says, so a check that answers "delivered" never drops a founded Question; a claim (`delivers`) the answer
 * leaves out carries over from the record.
 */
export function mergeChecked(record, again) {
  if (!again || !["delivered", "question"].includes(again.exit)) return null;
  const standing = standingQuestions(record);
  const questions = [...new Set([...standing, ...(again.questions || [])])];
  const exit = standing.length || again.exit === "question" ? "question" : "delivered";
  const delivers = again.delivers?.length ? again.delivers : record.delivers;
  const unfounded = exit === "question" ? (again.unfounded || []).filter((q) => questions.includes(q)) : [];
  // The first record's unproven entries stand unless the check names its own (#792): a checked delivery still holds on them.
  const unproven = again.unproven || record.unproven;
  return { exit, reason: again.reason || "", questions, ...(delivers ? { delivers } : {}), ...(unfounded.length ? { unfounded } : {}), ...(unproven?.length ? { unproven } : {}) };
}

/** Pendulum's own line comment when a review pass has nothing line-tied to say; the worker never answers it. */
export const PLACEHOLDER_MARKER = "<!-- pendulum:placeholder -->";
export const isPlaceholder = (body) => String(body || "").includes(PLACEHOLDER_MARKER);

// -------------------------------------------------------------- review diff

const GIT_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
/**
 * A path as `git diff` prints it on a `+++` line, unquoted: git puts a name holding a non-ASCII byte, a control
 * character, `"` or `\\` in double quotes with C escapes and each non-ASCII byte in octal (`"b/caf\\303\\251.md"`), and ends
 * a name holding a space with a tab. A malformed quoted name comes back as printed.
 */
export function gitDiffPath(raw) {
  const t = String(raw).replace(/\t$/, "").trim();
  if (!(t.length >= 2 && t.startsWith('"') && t.endsWith('"'))) return t;
  const bytes = [];
  const body = Array.from(t.slice(1, -1));
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const n = body[i + 1];
    const octal = body.slice(i + 1, i + 4).join("");
    if (Object.hasOwn(GIT_ESCAPES, n)) {
      bytes.push(GIT_ESCAPES[n]);
      i += 1;
    } else if (/^[0-3][0-7]{2}$/.test(octal)) {
      bytes.push(parseInt(octal, 8));
      i += 3;
    } else return t;
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The right-side line numbers a unified diff touches, per file: {path: Set(lines)} and first changed line. */
export function diffLines(diff) {
  const files = {};
  let path = null;
  let line = 0;
  let inHeader = false; // between `diff --git` and the first hunk: `---`/`+++` are file names, not content
  for (const raw of String(diff || "").split("\n")) {
    if (raw.startsWith("diff ")) {
      inHeader = true;
      continue;
    }
    if (inHeader && raw.startsWith("+++ ")) {
      const p = gitDiffPath(raw.slice(4)).replace(/^b\//, "");
      path = p === "/dev/null" ? null : p;
      if (path) files[path] ??= { lines: new Set(), first: null };
      continue;
    }
    if (inHeader && (raw.startsWith("--- ") || raw.startsWith("index ") || /^(new|deleted) file mode|^similarity|^rename|^old mode|^new mode|^Binary/.test(raw))) continue;
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      inHeader = false;
      line = Number(hunk[1]);
      continue;
    }
    if (!path) continue;
    if (raw.startsWith("+")) {
      files[path].lines.add(line);
      if (files[path].first === null) files[path].first = line;
      line += 1;
    } else if (raw.startsWith("-")) {
      // removed line: no right-side number
    } else if (raw.startsWith(" ")) {
      files[path].lines.add(line);
      line += 1;
    }
    // anything else ("\ No newline", "new file mode", "similarity index", "") is metadata
  }
  return files;
}

/** A path or line as review text shows it: on one line, no backtick to break the code span. */
const shownPath = (p) => String(p ?? "").replace(/[`\r\n]/g, "'");
const findingAt = (path, line) => (path ? `\`${shownPath(path)}\`${Number.isInteger(line) ? ` line ${line}` : ""}` : "the PR as a whole (no file named)");
/**
 * The record line Pendulum's reviewer's finding starts with (`<!-- pendulum:review-finding {...} -->`), what Pendulum
 * decides on later:
 * `entry`, the acceptance entry a first-pass finding is about (the next review's open findings), `decision`, the
 * trusted writer decision it carries out (findingDecision), `test`, what one of Pendulum's own findings on an entry's
 * test was raised for (base-proofs.mjs raisedKey), and, on a finding fitComments moved to a line GitHub takes, the `path` and `line` it was raised on (`path` null for
 * the PR as a whole; findingPath). The reviewer's own text is sanitised (`<!--` escaped), so only Pendulum writes it.
 */
export const findingLine = (v) => recordLine("review-finding", v);
/** A finding's body as its record (findingLine, the first line alone) and the text after it: `{mark: null, text}` with none. */
export function splitFinding(body) {
  const s = String(body ?? "");
  const cut = s.indexOf("\n");
  const mark = markerRecord(cut === -1 ? s : s.slice(0, cut), "review-finding");
  return mark ? { mark, text: cut === -1 ? "" : s.slice(cut + 1) } : { mark: null, text: s };
}
/** The record of finding `c` (its body's first line, findingLine), or null. */
export const findingMark = (c) => splitFinding(c?.body).mark;

/**
 * The file a line comment's finding was raised on (`c`, as GitHub lists it): the `path` of its record (findingLine) when
 * fitComments moved it to a line GitHub takes, else the comment's own path; null for a finding on the PR as a whole.
 */
export function findingPath(c) {
  const mark = findingMark(c);
  if (mark && Object.hasOwn(mark, "path")) return typeof mark.path === "string" && mark.path ? mark.path : null;
  return c?.path || null;
}

/**
 * Place each comment on a line GitHub takes. `shown` maps each path that takes comments to {lines (Set), first}, in
 * the diff's order. A comment on a line its file shows stays; one on its file elsewhere moves to the file's first line;
 * one on a file that takes none moves to the first file (the same line when that file shows it, else its first). A
 * moved comment starts with its record (findingLine) naming the file and line the finding is about, then a note naming
 * them and `why` it moved, and carries them and its own text as `at`, so a second fitting keeps that note and a review
 * body sets the finding out without it.
 * Pendulum's placeholder moves without a note. Returns {inline, aside: those with nowhere to go}.
 */
function fitComments(comments, shown, why) {
  const paths = [...shown.keys()];
  const inline = [];
  const aside = [];
  for (const c of comments || []) {
    const line = Number(c?.line);
    if (shown.get(c?.path)?.lines.has(line)) {
      inline.push(c);
      continue;
    }
    if (!paths.length) {
      aside.push(c);
      continue;
    }
    const path = shown.has(c?.path) ? c.path : paths[0];
    const to = shown.get(path);
    const placed = { ...c, path, line: path !== c?.path && to.lines.has(line) ? line : to.first };
    if (!c.at && !isPlaceholder(c.body)) {
      placed.at = { path: c.path, line: Number.isInteger(line) && line > 0 ? line : null, body: c.body };
      // Its record (findingLine) first, with where it was raised; the note people read after it.
      const { mark, text } = splitFinding(c.body);
      placed.body = `${findingLine({ ...mark, path: c.path || null, line: placed.at.line })}\n**Finding on ${findingAt(c.path, placed.at.line)}**, ${why}, so it is placed here:\n\n${text}`;
    }
    inline.push(placed);
  }
  return { inline, aside };
}

/** The right-side lines each file shows, from [path, diffLines entry] pairs in order: context lines take comments as added ones do. */
function shownFiles(entries) {
  const shown = new Map();
  for (const [path, v] of entries) if (v?.lines.size) shown.set(path, { lines: v.lines, first: v.first ?? Math.min(...v.lines) });
  return shown;
}

/**
 * Fit reviewer findings to the diff: a comment on a line the diff does not show moves to the file's first changed
 * line (or its first shown line, when it only deletes); a comment on a file outside the diff moves to the first shown
 * file. A moved comment starts with a note naming the file and line the finding is about (`at`). When the diff shows
 * no line at all (it only deletes), the findings come back unplaced, each with its own path and line: postReview sets
 * them out in the review body, where they count until answered. Returns the comments.
 */
export function snapComments(findings, diff) {
  const shown = shownFiles(Object.entries(diffLines(diff)));
  const first = shown.keys().next().value ?? null;
  const clean = [];
  for (const f of findings || []) {
    if (!f || typeof f.body !== "string" || !f.body.trim()) continue;
    // A finding with no path names no place to point at: it goes to the first shown line as it is.
    const path = typeof f.path === "string" ? f.path.replace(/^\.\//, "") : null;
    if (!first) clean.push({ path, line: Number.isInteger(Number(f.line)) && Number(f.line) > 0 ? Number(f.line) : null, side: "RIGHT", body: f.body.trim() });
    else clean.push({ path: path ?? first, line: path ? f.line : shown.get(first).first, side: "RIGHT", body: f.body.trim() });
  }
  return first ? fitComments(clean, shown, "which this PR's diff does not show").inline : clean;
}

/**
 * Fit `comments` to the lines GitHub takes comments on, by the PR's file listing (`files`, its files API): a file listed
 * with a patch, on a line that patch shows on the new side. GitHub refuses a whole review (422) for one comment on a
 * file it lists without a patch ("diff is too large") or on a line outside the patch ("Line could not be resolved"),
 * and a file past the listing is not known to take one. Each such comment moves as snapComments moves one (to the same
 * file's first line when it has a patch, else the first file's), with the note naming where the finding is. Returns
 * {inline, moved (how many of inline moved), aside (no file in the listing takes a comment: these go in the body)}.
 */
export function fitToFiles(comments, files) {
  const listed = [];
  for (const f of files || []) {
    if (typeof f?.filename !== "string" || typeof f.patch !== "string" || !f.patch) continue;
    const d = diffLines(`diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}\n`)[f.filename];
    if (d) listed.push([f.filename, d]);
  }
  const { inline, aside } = fitComments(comments, shownFiles(listed), "where GitHub takes no line comment");
  const kept = new Set(comments || []);
  return { inline, moved: inline.filter((c) => !kept.has(c)).length, aside };
}

/** A comment as GitHub's review API takes it (Pendulum's own fields, such as `at`, left off). */
export const reviewComment = (c) => ({ path: c.path, line: c.line, side: c.side || "RIGHT", body: c.body });

/** The most of a review body Pendulum writes in full (GitHub refuses one over 65,536 characters). */
export const REVIEW_BODY_MAX = 60_000;

const markerJson = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

/**
 * A review's body with the comments that cannot be line comments set out under it, each under its file and line and
 * after a marker (bodyFindings reads them back, so the answer pass gets them and they count until answered). A `<!--`
 * in a comment is escaped so no text in the body reads as a marker; the finding's record (findingLine: its
 * entry and decision) is written again by Pendulum as its first line, so the next review reads it. Past `max`, a finding keeps its marker and place
 * but not its text; past `hard`, the rest are one marker that says how many were cut, itself a finding to answer.
 * Pendulum's placeholder goes in as plain text: it is no finding.
 */
export function reviewBody(body, comments, max = REVIEW_BODY_MAX, hard = max + 5_000) {
  // Pendulum's placeholder is no finding: its text goes in as it is, with nothing to answer.
  const aside = (comments || []).filter((c) => !isPlaceholder(c?.body));
  const head = `${String(body ?? "")}${(comments || []).filter((c) => isPlaceholder(c?.body)).map((c) => `\n\n${String(c.body).replace(PLACEHOLDER_MARKER, "").trim()}`).join("")}`;
  if (!aside.length) return head;
  let out = `${head}\n\n${aside.length} finding(s) GitHub cannot take as a line comment (it shows no patch for the file, or not that line), so they are here:`;
  for (let i = 0; i < aside.length; i += 1) {
    const c = aside[i];
    const at = c?.at || { path: c?.path, line: Number.isInteger(c?.line) ? c.line : null };
    // The finding's own record (findingLine: its entry and decision) stays the first line of its text as
    // bodyFindings reads it, written again by Pendulum; the marker before it names its file and line, so the record's
    // own place (where fitComments moved it from) is left out.
    const { mark, text } = splitFinding(c?.at?.body ?? c?.body);
    const kept = mark ? Object.fromEntries(Object.entries(mark).filter(([k]) => k !== "path" && k !== "line")) : {};
    const own = Object.keys(kept).length ? `${findingLine(kept)}\n` : "";
    const top = `\n\n${recordLine("finding", { n: i + 1, path: String(at.path ?? ""), line: at.line })}\n${own}**${findingAt(at.path, at.line)}**\n\n`;
    const full = `${top}${text.replace(/<!--/g, "&lt;!--")}`;
    const short = `${top}(This finding's text is cut: past GitHub's size limit for a review body.)`;
    if (out.length + full.length <= max) out += full;
    else if (out.length + short.length <= hard) out += short;
    else {
      out += `\n\n${recordLine("finding", { n: i + 1, cut: aside.length - i })}\n(${aside.length - i} more finding(s) are cut: past GitHub's size limit for a review body)`;
      break;
    }
  }
  return out;
}

/** The id of a finding in a review body, as the answer pass and its reply marker name it. */
export const bodyFindingId = (reviewId, n) => `r${reviewId}-${n}`;
export const isBodyFindingId = (id) => typeof id === "string" && /^r\d+-\d+$/.test(id);

/**
 * The findings Pendulum set out in a review body (reviewBody), in order: {n, path, line, body}; a cut tail is one finding
 * whose `cut` says how many it stands for. Read only from a review Pendulum trusts as its own.
 */
export function bodyFindings(body) {
  const out = [];
  let cur = null;
  for (const raw of String(body ?? "").split("\n")) {
    // The marker before each finding (reviewBody): its number, file and line. Any other line, a finding's own record
    // (findingLine) included, is text of the finding before it.
    const v = markerRecord(raw, "finding");
    if (v && Number.isInteger(v.n) && v.n > 0) {
      cur = { n: v.n, path: typeof v.path === "string" ? v.path : null, line: Number.isInteger(v.line) ? v.line : null, ...(Number.isInteger(v.cut) ? { cut: v.cut } : {}), lines: [] };
      out.push(cur);
      continue;
    }
    if (cur) cur.lines.push(raw);
  }
  return out.map(({ lines, ...f }) => ({ ...f, body: lines.join("\n").trim() }));
}

/**
 * A patch's hunks as git (and GitHub's diff media type) cut them: three lines of context around each change, and two
 * hunks only where their context meets. The files API's patches join hunks a little further apart, which would show
 * (and take comments on) lines GitHub's diff does not.
 */
export function gitHunks(patch, context = 3) {
  const out = [];
  const lines = String(patch).split("\n");
  for (let i = 0; i < lines.length; ) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(lines[i]);
    if (!h) {
      out.push(lines[i]);
      i += 1;
      continue;
    }
    // The hunk's body, each line with its old and new numbers ("\ No newline" rides with the line before it).
    const body = [];
    // A side with no lines names the line before it (-0,0 for a new file): its next line is one on.
    let [o, n] = [Number(h[1]) + (h[2] === "0" ? 1 : 0), Number(h[3]) + (h[4] === "0" ? 1 : 0)];
    for (i += 1; i < lines.length && !lines[i].startsWith("@@ "); i += 1) {
      const l = lines[i];
      if (l.startsWith("\\") && body.length) {
        body.at(-1).tail.push(l);
        continue;
      }
      const kind = l[0] === "+" || l[0] === "-" ? l[0] : " ";
      body.push({ l, kind, o, n, tail: [] });
      if (kind !== "+") o += 1;
      if (kind !== "-") n += 1;
    }
    // A line is shown when a change is at most `context` lines from it (one pass each way).
    const near = body.map(() => Infinity);
    for (let k = 0, last = -Infinity; k < body.length; k += 1) {
      if (body[k].kind !== " ") last = k;
      near[k] = k - last;
    }
    for (let k = body.length - 1, next = Infinity; k >= 0; k -= 1) {
      if (body[k].kind !== " ") next = k;
      near[k] = Math.min(near[k], next - k);
    }
    const keep = near.map((d) => d <= context);
    let first = true;
    for (let k = 0; k < body.length; ) {
      if (!keep[k]) {
        k += 1;
        continue;
      }
      let e = k;
      while (e < body.length && keep[e]) e += 1;
      const part = body.slice(k, e);
      const olds = part.filter((b) => b.kind !== "+").length;
      const news = part.filter((b) => b.kind !== "-").length;
      const oStart = olds ? part.find((b) => b.kind !== "+").o : part[0].o - 1;
      const nStart = news ? part.find((b) => b.kind !== "-").n : part[0].n - 1;
      out.push(`@@ -${oStart},${olds} +${nStart},${news} @@${first ? h[5] : ""}`);
      for (const b of part) out.push(b.l, ...b.tail);
      first = false;
      k = e;
    }
  }
  return out.join("\n");
}

/**
 * A unified diff made from GitHub's per-file listing (a PR's files or a comparison's), as GitHub's diff media type
 * shows it less the index lines; diffLines and snapComments read it the same. A file listed without a patch (binary,
 * a pure rename, or too large for the API) gets its header and a note in place of hunks, so no comment lands on it.
 */
export function filesDiff(files) {
  const out = [];
  for (const f of files || []) {
    const name = typeof f?.filename === "string" ? f.filename : "";
    if (!name) continue;
    const old = typeof f.previous_filename === "string" && f.previous_filename ? f.previous_filename : name;
    out.push(`diff --git a/${old} b/${name}`);
    if (f.status === "renamed" && old !== name) out.push(`rename from ${old}`, `rename to ${name}`);
    out.push(`--- ${f.status === "added" ? "/dev/null" : `a/${old}`}`, `+++ ${f.status === "removed" ? "/dev/null" : `b/${name}`}`);
    if (typeof f.patch === "string" && f.patch) out.push(gitHunks(f.patch.replace(/\n$/, "")));
    else if (f.changes || f.status !== "renamed") out.push("(GitHub lists this file without a patch: binary, or too large for its API)");
  }
  return out.length ? `${out.join("\n")}\n` : "";
}

/** The files the API lists with changes but no patch (too large for it): a diff made from them never shows those. */
export const unpatchedFiles = (files) => (files || []).filter((f) => !(typeof f?.patch === "string" && f.patch) && Number(f?.changes) > 0).length;

/**
 * The most of a PR's diff the reviewer's prompt carries: about 50,000 tokens, the rest read in the checkout. A whole
 * diff of a million characters made one ~511,000-token first call at the long-context rate, which Codex then compacted
 * away (clockgrove #955: about $8 of a $14.79 review on gpt-6.3-astra).
 */
export const REVIEW_DIFF_CAP = 200_000;

/**
 * The diff as the reviewer's prompt shows it, within `cap` characters. The files the repository declares generated
 * (`generated`, a Set of paths: the `pendulum-generated` attribute on the default branch, outbox.mjs generated) are not
 * shown. Over the cap, the smallest files are shown first, whole, in the diff's order, until the next would not fit:
 * hand-written changes are small next to data and snapshots, so they are the ones the prompt keeps. Every file not
 * shown is listed by name with its size in lines of diff, to read in the checkout with `git diff`. A first
 * file over the cap alone is cut mid-file. Findings are still fitted to the whole diff.
 */
export function promptDiff(diff, { cap = REVIEW_DIFF_CAP, generated = null } = {}) {
  const s = String(diff ?? "");
  const parts = s.split(/^(?=diff --git )/m).map((text, i) => ({ text, i, path: diffPath(text) }));
  const gen = parts.filter((p) => p.path && generated?.has(p.path));
  const rest = parts.filter((p) => !gen.includes(p));
  const counts = (p) => `- \`${p.path ?? "(a deleted file)"}\`: ${p.text.split("\n").length} lines of diff`;
  const listed = (title, ps) => (ps.length ? `(${title}; read them in the checkout with \`git diff\` against the base branch if the review needs them)\n${ps.map(counts).join("\n")}\n` : "");
  const genList = listed(`${gen.length} generated file(s), declared \`pendulum-generated\`, are not shown`, gen);
  const whole = rest.map((p) => p.text).join("");
  if (whole.length + genList.length <= cap) return `${whole}${genList}`;
  // Over the cap: the smallest first, until the next does not fit, with room kept for every file's line in the list.
  const shown = new Set();
  let used = genList.length + rest.reduce((n, p) => n + counts(p).length + 1, 200);
  for (const p of [...rest].sort((x, y) => x.text.length - y.text.length)) {
    if (used + p.text.length > cap) break;
    shown.add(p);
    used += p.text.length;
  }
  if (!shown.size && rest.length) {
    // One file larger than the cap alone: its start, cut at a line.
    const first = rest[0].text;
    const room = Math.max(0, cap - genList.length - 200);
    const cut = first.lastIndexOf("\n", room - 1) + 1 || room;
    return `${first.slice(0, cut)}(the diff is cut here at ${cut} of ${s.length} characters; ${rest.length} file(s) are not shown in full: read them in the checkout with \`git diff\` against the base branch)\n${genList}`;
  }
  const left = rest.filter((p) => !shown.has(p));
  const text = rest.filter((p) => shown.has(p)).map((p) => p.text).join("");
  return `${text}${listed(`${left.length} file(s) are not shown, the largest of the change, to keep this prompt within ${cap} characters`, left)}${genList}`;
}

/** The new-side path of one file's part of a git diff (diffLines), or null for a deleted file. */
const diffPath = (part) => Object.keys(diffLines(part))[0] ?? null;

/** The paths a git diff touches, new side (diffPath of each file's part). */
export const diffPaths = (diff) => String(diff ?? "").split(/^(?=diff --git )/m).map(diffPath).filter(Boolean);

/** The instruction files a harness reads in a directory, as each documents them: Codex's, Claude Code's. */
export const RULE_FILE_NAMES = Object.freeze(["AGENTS.md", "CLAUDE.md"]);
/** Copilot's repository instruction file, which it reads at this one path. */
export const COPILOT_RULE_FILE = ".github/copilot-instructions.md";
/** The repository's review instructions, what matters in a review of it, read at the root. */
export const REVIEW_RULE_FILE = "REVIEW.md";

/**
 * Where the repository's instruction files would be for a change to `paths` (repository paths, `/`-separated; #1378):
 * RULE_FILE_NAMES at the root and in each directory above a changed file, since an instruction file speaks for its
 * directory's subtree, then COPILOT_RULE_FILE and REVIEW_RULE_FILE; the root's first, then by path. The reviewer is told which of them exist
 * (review.mjs ruleFilesAt), so the files it reads as rules grow with the directories a change touches, never with the
 * repository's size.
 */
export function ruleFileCandidates(paths = []) {
  const dirs = new Set([""]);
  for (const p of paths) {
    const parts = String(p).split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(`${parts.slice(0, i).join("/")}/`);
  }
  return [...[...dirs].sort().flatMap((d) => RULE_FILE_NAMES.map((n) => `${d}${n}`)), COPILOT_RULE_FILE, REVIEW_RULE_FILE];
}

/**
 * The JSON Schema the reviewer's answer is held to (harness.mjs runHarness `schema`: Claude Code's --json-schema, Codex's
 * --output-schema, a strict schema, so every field is required and an optional one is null). `entries`: the issue's
 * acceptance entries (acceptanceEntries); with some, a judgment's `entry` is one of their ids exactly, and a comment's
 * is one of them or null (a finding on a repository rule or a Pendulum review rule). `decisions`: the stage's trusted decisions; a `decision` is
 * one of their keys exactly, or null. `bug`: comments only, with no entry or decision. `lines`: the lines of a project's list the Objective is the home of ([{id}]); with some, the answer
 * judges each in `lines`, and with none the schema has no such field. `removal` (REMOVAL_SCHEMA) is always asked.
 */
export function reviewSchema({ entries = [], decisions = [], bug = false, lines = [] } = {}) {
  const ids = (entries || []).map((e) => String(e.id));
  const keys = [...new Set((decisions || []).map((d) => d?.key).filter((k) => typeof k === "string"))];
  const one = (values, nullable) => (values.length ? { type: nullable ? ["string", "null"] : "string", enum: nullable ? [...values, null] : values } : { type: nullable ? ["string", "null"] : "string" });
  const decision = keys.length ? one(keys, true) : { type: "null" };
  const object = (properties) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
  const comment = object({ path: { type: "string" }, line: { type: "integer" }, entry: bug ? { type: "null" } : one(ids, true), body: { type: "string" }, decision: bug ? { type: "null" } : decision });
  if (bug) return object({ comments: { type: "array", items: comment } });
  const judgment = object({ entry: one(ids, false), met: { type: "boolean" }, path: { type: ["string", "null"] }, line: { type: ["integer", "null"] }, evidence: { type: "string" }, deferred: { type: "boolean" }, decision });
  // The lines of its project's list this Objective is the home of (project.mjs linesFor): judged only where it has some.
  const line = lines.length ? { lines: { type: "array", items: object({ line: one(lines.map((l) => String(l.id)), false), met: { type: "boolean" }, evidence: { type: "string" } }) } } : {};
  return object({ acceptance: { type: "array", items: judgment }, comments: { type: "array", items: comment }, removal: REMOVAL_SCHEMA, ...line });
}

/** A bug pass can only answer with comments. In particular an acceptance list alone is no answer on Copilot. */
export function bugAnswer(value) {
  return reviewOfValue({ comments: value?.comments });
}

/** Only these reasons from a review record reach the finish card. */
const BUG_MISSES = {
  cap: "its remaining budget was insufficient",
  time: "there was too little time left",
  refused: "the provider refused it",
  limit: "the provider reported a usage limit",
  outage: "the provider or network was unavailable",
  error: "the call failed",
  missed: "neither attempt returned a usable answer",
  missing: "the session supplied no bug review",
};
export const bugMissLine = (reason) => Object.hasOwn(BUG_MISSES, reason) ? `The bug pass did not run because ${BUG_MISSES[reason]}.` : null;

/** Where a removal of behaviour is asked for (reviewSchema `removal.asked`): the issue, its project's list, a maintainer's decision; null for nowhere. */
export const REMOVAL_ASKED = Object.freeze(["issue", "project", "decision"]);
/**
 * The reviewer's required answer on what the change takes away (#1738): `kind`, `none` (it removes nothing anyone
 * has), `moved` (what it removes was unused, or lives on elsewhere) or `behaviour` (users, callers, authors or
 * operators lose something they have); for `behaviour`, `lost` says what and `path` where it was, and `asked` where
 * that loss is asked for, null when nowhere.
 */
const REMOVAL_SCHEMA = { type: "object", additionalProperties: false, required: ["kind", "lost", "path", "asked"], properties: { kind: { type: "string", enum: ["none", "moved", "behaviour"] }, lost: { type: "string" }, path: { type: ["string", "null"] }, asked: { type: ["string", "null"], enum: [...REMOVAL_ASKED, null] } } };

/**
 * Pendulum's own finding for a reviewer's `removal` answer (REMOVAL_SCHEMA), or null: behaviour is lost and nothing
 * asks for the loss. Any other answer, or none, is no finding: only a stated, unasked loss is.
 */
export function removalFinding(removal) {
  if (removal?.kind !== "behaviour" || REMOVAL_ASKED.includes(removal.asked)) return null;
  return { path: typeof removal.path === "string" && removal.path ? removal.path : undefined, body: `Pendulum: the reviewer found that this change removes behaviour someone has, and that neither the issue, its project's list nor a maintainer's decision asks for that: ${String(removal.lost ?? "").trim() || "it did not say what"}. Keep the behaviour, or have a maintainer say on the issue that it goes.` };
}

/**
 * A pass's answer (runHarness's record `structured`, the value its answer schema reviewSchema held it to; on Copilot, which
 * has no such option, its last message read whole as one JSON value) as the reviewer's answer: `comments` (line-tied
 * findings) and `acceptance` (one judgment per acceptance entry, {entry, met, path, line, evidence}, with `deferred` or
 * `decision`, a decision's key, where the answer gives one; null when the answer has no such list), and `parsed`:
 * whether it is an answer at all, an object with a `comments` or `acceptance` list. With the issue's entry `ids`, a
 * judgment whose entry is none of them by entryKey (as unjudgedEntries and reviewPost compare: "b." is B, "AC B" is
 * none) is dropped, as the schema refuses it, so that entry counts as unjudged.
 */
export function reviewOfValue(v, ids = null) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !(Array.isArray(v.comments) || Array.isArray(v.acceptance))) return { comments: [], acceptance: null, parsed: false };
  const known = ids?.length ? new Set(ids.map(entryKey)) : null;
  const acceptance = Array.isArray(v.acceptance)
    ? v.acceptance
        .filter((a) => a && (typeof a.entry === "string" || typeof a.entry === "number") && typeof a.met === "boolean" && (!known || known.has(entryKey(a.entry))))
        .map((a) => ({ entry: String(a.entry).trim(), met: a.met, path: typeof a.path === "string" ? a.path : null, line: Number.isInteger(a.line) ? a.line : null, evidence: typeof a.evidence === "string" ? a.evidence : "", ...(a.deferred === true ? { deferred: true } : {}), ...(typeof a.decision === "string" && a.decision.trim() ? { decision: a.decision.trim() } : {}) }))
    : null;
  return { comments: Array.isArray(v.comments) ? v.comments : [], acceptance, parsed: true };
}

/** An entry id as written ("**B**", "b.") reduced to its key ("B"), for matching ids to entries; inner dots stay ("1.2" is not "12"). */
export const entryKey = (id) =>
  String(id ?? "")
    .replace(/[*_`()\s]/g, "")
    .replace(/[:.]+$/, "")
    .toUpperCase();

/**
 * The acceptance entries an issue states, so the reviewer judges each one: the top-level list items in the section the
 * pendulum-file skill writes, a Markdown heading whose text is exactly `Acceptance` (any level, any case), down to the
 * next heading of its level or above; items under its sub-headings are entries too. Each is {id, text}: the id is the
 * item's own label ("- **B:** ..." is B) or else its 1-based position, unique (a label an earlier label took is
 * dropped; a position a label or an earlier entry took gives way to the next free one); nested items and continuation lines join their
 * entry's text. [] when the issue has no such section: the reviewer then names the entries from the issue text itself.
 */
/**
 * An acceptance list item's own label (`**A2:**`, `B.`, `3)`), or null, and its words after the label: the entry as
 * written, whatever it is labelled (proofs.mjs askKey keys an entry's answer on these).
 */
export function entryLabel(text) {
  const t = String(text ?? "").trim();
  const m = /^\*\*([A-Za-z0-9]{1,3})[:.)]?\*\*:?\s*|^([A-Z]|\d{1,2})[:.)]\s+/.exec(t);
  return { label: m ? m[1] || m[2] : null, words: m ? t.slice(m[0].length).trim() : t };
}

export const acceptanceEntries = (body) => acceptanceRead(body).entries;

/**
 * An issue's text with its Acceptance section left out (acceptanceEntries reads that section): its goal, context and
 * decisions, as a reader gets them who makes a list of its own of what the goal asks (project.mjs).
 */
export const outsideAcceptance = (body) => acceptanceRead(body).outside;

/** One read of an issue's text: its acceptance `entries` (acceptanceEntries) and every line `outside` that section. */
function acceptanceRead(body) {
  const entries = [];
  const outside = [];
  // The section's heading level while inside it, else 0.
  let level = 0;
  let current = null;
  const fence = codeFence();
  for (const raw of String(body || "").replace(/\r\n?/g, "\n").split("\n")) {
    if (fence.read(raw)) {
      if (!level) outside.push(raw);
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(raw);
    if (heading) {
      current = null;
      if (level && heading[1].length > level) continue;
      level = heading[2].toLowerCase() === "acceptance" ? heading[1].length : 0;
      if (!level) outside.push(raw);
      continue;
    }
    if (!level) {
      outside.push(raw);
      continue;
    }
    const item = /^\s{0,1}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(raw);
    if (item) {
      current = { id: entryLabel(item[1]).label, text: item[1].trim() };
      entries.push(current);
    } else if (current && raw.trim()) {
      current.text += ` ${raw.trim()}`;
    } else if (!raw.trim()) {
      current = null;
    }
  }
  // Every id is unique, so acceptance.json, the task card and the ledger's check name one entry each: a label an earlier
  // entry's label already took is dropped, and an entry with no label takes its position, else the next one no entry has.
  const seen = new Set();
  const labels = entries.map((e) => {
    if (e.id === null || seen.has(entryKey(e.id))) return null;
    seen.add(entryKey(e.id));
    return e.id;
  });
  return {
    entries: entries.map((e, i) => {
      let id = labels[i];
      for (let n = i + 1; id === null; n += 1) if (!seen.has(entryKey(String(n)))) id = String(n);
      seen.add(entryKey(id));
      return { id, text: e.text };
    }),
    outside: outside.join("\n"),
  };
}

// ------------------------------------------------------- no-queue fallback

/** Send-backs for a rebase one Objective gets in REBASE_WINDOW_MS before it Blocks, by default (the rebase_limit setting):
 * those of a PR that others merged ahead of count nothing (act.mjs `overtaken`), so these are a finished PR's own. */
export const REBASE_LIMIT = 5;
export const REBASE_WINDOW_MS = 24 * 3600_000;

/**
 * The dispatcher's decision for an In-review PR (its review pass is done) that cannot merge:
 *  - with a merge queue, a conflicting PR ("dirty") is evicted by the queue; a PR merely behind
 *    is the queue's own job and is left alone;
 *  - without a queue, strict required checks refuse a PR that is behind or conflicting and
 *    nothing updates it.
 * A PR merely behind without a queue is "update": GitHub merges the default branch into it in
 * one API call (no runner, no model) and its checks re-run; only a conflicting PR needs a worker.
 * "rebase" sends it back to a worker job, again each time other PRs merged since its last rebase (a new base is
 * progress). It Blocks only when rebasing cannot progress: "stuck" (`stuck`, session.mjs rebaseMarkers: the default
 * branch is still the base the last rebase resolved a conflict against, and the branch still conflicts with it), or
 * "limit" (`rebases`: `limit` send-backs that pushed in REBASE_WINDOW_MS, the rebase_limit setting, so two Objectives
 * cannot chase each other forever). "ignore" covers drafts, clean and unknown states.
 */
export function staleDecision({ pr, rebases = 0, stuck = null, queue = false, reviewing = false, reviewRunning = false, limit = REBASE_LIMIT }) {
  if (!pr || pr.draft) return "ignore";
  // A review job is running on it (the label comes off at that job's exit): its answer pass may
  // push and its own validation decides; a send-back now would race it (two jobs on one branch).
  // A conflicting PR fires no new pull_request run, but a review job that began before a sibling's merge made it
  // conflict is still running: only when none is (reviewRunning, from the live jobs) does it go back for the rebase.
  if (reviewing && (pr.mergeable_state !== "dirty" || reviewRunning)) return "ignore";
  const stale = queue ? pr.mergeable_state === "dirty" : ["behind", "dirty"].includes(pr.mergeable_state);
  if (!stale) return "ignore";
  if (!queue && pr.mergeable_state === "behind") return "update";
  if (stuck) return "stuck";
  return rebases >= limit ? "limit" : "rebase";
}

/** At most this many conflicting files go into a rebase record (ontoRecord) and its Block. */
const ONTO_FILES = 30;

/**
 * The worker records each conflicting merge on the PR with its starting head, base and files.
 * A record whose `from` is no longer the PR's head
 * belongs to a pass that pushed; the dispatcher compares its base with the default branch now (staleDecision "stuck").
 */
export function ontoRecord(issue, { from, base, files = [], defaultBranch = "main", at }) {
  const list = [...new Set((files || []).map(String).filter(Boolean))].slice(0, ONTO_FILES);
  return noteLine(marker(issue, "onto", `${from}:${base}`), { at, files: list }, `rebasing onto \`${defaultBranch}\` at ${String(base).slice(0, 7)} conflicts in ${conflictFiles(list.map((f) => f.replace(/[\s<>]+/g, " ")))}; the worker resolves it.`);
}

/** One line of the PR's records comment (prNotes): its marker `mark` with `record` in it, as JSON no text of which can close it, then what a person reads. */
export const noteLine = (mark, record, text) => `${mark.replace(/ -->$/, "")} ${markerJson(record)} --> Pendulum: ${text}`;

/**
 * Pendulum's notes of `kind` on Objective `issue`'s PR among its own `comments`, oldest first: `rebase`, a send-back
 * (session.mjs rebaseNotice), or `onto`, a merge that conflicted (ontoRecord). Each is a line of the PR's records
 * comment (session.mjs recordOnPr) that carries its own time, or a comment of its own, whose time is its posting.
 * `{key, at, data}`: what its marker names after the kind, when, and its record, `{}` for none.
 */
export function prNotes(comments, issue, kind) {
  const note = new RegExp(`^<!-- pendulum:${Number(issue)}:${kind}:([0-9a-f:]+)(?: (\\{[^>\\n]*\\}))? -->`);
  const read = (text, posted) => {
    const m = note.exec(text);
    if (!m) return [];
    const data = parsedObject(m[2]) ?? lastRecord(text, "sendback") ?? {};
    const at = posted ?? data.at;
    return Number.isFinite(Date.parse(at)) ? [{ key: m[1], at, data }] : [];
  };
  const notes = (comments || []).flatMap((c) => {
    const body = String(c?.body ?? "");
    return body.startsWith(marker(issue, "records")) ? body.split("\n").slice(1).flatMap((l) => read(l, null)) : read(body, c?.created_at);
  });
  return notes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
/** `json` as an object, or null. */
function parsedObject(json) {
  try {
    const v = JSON.parse(json ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The rebases that conflicted, as ontoRecord noted them among `comments` (prNotes): `{from, base, files, at}` each. */
export const ontoNotes = (comments, issue) =>
  prNotes(comments, issue, "onto").map(({ key, at, data }) => ({ from: key.split(":")[0], base: key.split(":")[1], files: (Array.isArray(data.files) ? data.files : []).map(String), at }));

/** Files named in a notice: code-quoted, at most ten, then how many more. */
export function conflictFiles(files = []) {
  if (!files.length) return "no file git named";
  const shown = files.slice(0, 10).map((f) => `\`${f}\``).join(", ");
  return files.length > 10 ? `${shown} and ${files.length - 10} more` : shown;
}

/**
 * Why a send-back Blocks (staleDecision): "stuck" with the record whose conflict came back on the same base, or
 * "limit" with the last record seen (its files, when there is one). `behind`: the PR only fell behind (no merge queue)
 * and GitHub's update-branch refused it, so it is said as behind, not conflicting. `limit`: the rebase_limit in force.
 */
export function rebaseBlockReason(why, { record = null, defaultBranch = "main", behind = false, limit = REBASE_LIMIT } = {}) {
  const against = behind ? `is behind \`${defaultBranch}\`` : `conflicts with \`${defaultBranch}\``;
  if (why === "stuck") return `rebasing makes no progress: the branch still ${against} at ${String(record?.base).slice(0, 7)}, the base the worker's last rebase resolved a conflict against (in ${conflictFiles(record?.files)})`;
  const last = record ? ` (last conflict: ${conflictFiles(record.files)})` : "";
  return `the branch was rebased ${limit} times in 24 h as other PRs merged, and it ${against} again${behind ? " with GitHub unable to update it" : ""}${last}: these Objectives keep overlapping. Order them (\`blocked_by\`) or set \`max_concurrent: 1\` for the stretch`;
}

/**
 * Whether the PR conflicts with its base at `sha`, the head this stage pushed. GitHub builds no merge ref for a
 * conflicting PR, so no `pull_request` run starts and its required checks never report. Only a read of that head
 * counts: right after a push GitHub may still answer for the one before it.
 */
export function conflictsAt(pr, sha) {
  return !!pr && !!sha && pr.head?.sha === sha && pr.mergeable_state === "dirty";
}

/** Times one reviewed PR is put in the merge queue: the first enqueue and one more after the queue drops it. */
export const QUEUE_TRIES = 2;
/**
 * How long a merge queue commit may wait with no CI begun on it (queueGate) before Pendulum reads it as stalled (#295):
 * the default of the repository's queue_stall_minutes (STALL_DEFAULTS `queueMs`).
 */
export const QUEUE_STALL_MS = 10 * 60_000;
/** The code Pendulum gives a stalled queue entry it took out itself: GitHub started no check on the queue's commit. */
export const STALL_CODE = "checks_never_started";
/** The code Pendulum gives a queue entry it took out because a required check started and did not finish in time (#2683). */
export const HUNG_CODE = "checks_hung";
/**
 * The code Pendulum gives a queue entry it took out because a review thread the answer pass takes (answerPassThread)
 * opened while it waited (#885): the answer pass's, so no drop and no person's hold (queueRetry).
 */
export const THREADS_CODE = "review_threads";
/** The code Pendulum gives a queue entry it took out because the Objective was edited since its plan: no drop, no hold. */
export const EDIT_CODE = "objective_edited";
/** The code Pendulum gives a queue entry it took out for HOLD_LABEL: no drop, and the label, not a removal, holds it. */
export const HOLD_CODE = "maintainer_hold";
/** The codes of Pendulum's own removals that are neither a drop nor a person's hold (queueRetry). */
const NO_DROP_CODES = new Set([THREADS_CODE, EDIT_CODE, HOLD_CODE]);
/** The merge queue's check timeout setup writes (github.mjs ensureRuleset), assumed when the ruleset is unread. */
export const SETUP_QUEUE_TIMEOUT_MIN = 60;
/** The shortest fallback bound for a running required check on a queue commit, whatever the queue's own timeout. */
export const QUEUE_HUNG_FLOOR_MS = 20 * 60_000;

/**
 * The fallback bound for a running required check on a queue commit (#2683), used where its progress cannot be judged
 * (a step with no history, a check that is no Actions job): the later of half the merge queue's check timeout
 * (`check_response_timeout_minutes`) and 10 minutes before it, never under QUEUE_HUNG_FLOOR_MS; SETUP_QUEUE_TIMEOUT_MIN's
 * when the timeout is unread. At 60 that is 50 minutes, counted from the job's own start.
 */
export function queueHungMs(timeoutMinutes) {
  const t = Number(timeoutMinutes);
  const m = Number.isFinite(t) && t > 0 ? t : SETUP_QUEUE_TIMEOUT_MIN;
  return Math.max(QUEUE_HUNG_FLOOR_MS, Math.round((m * 60_000) / 2), (m - 10) * 60_000);
}
/** The fallback bound when the queue's timeout is unread (50 minutes). */
export const QUEUE_HUNG_MS = queueHungMs(null);

/**
 * The margin over a step's normal duration: a step is stalled only past max(3 x its baseline, its baseline + this), so
 * never under this, whatever its history (a warm-cache baseline is too tight for an install or a build). The default of
 * the repository's step_stall_floor_minutes (STALL_DEFAULTS `floorMs`).
 */
export const STEP_STALL_FLOOR_MS = 15 * 60_000;

/**
 * When a check counts as hung, limits a person owns (#423): `factor` and `floorMs`, a step is stalled past
 * max(factor x its normal duration, it + floorMs) (step_stall_factor, step_stall_floor_minutes); `queueMs`, a merge queue
 * commit with no CI begun on it is stalled past this (queue_stall_minutes). Every function here and in session.mjs that
 * judges a hang takes a `stall` of this shape (inputs.mjs resolveInputs `stall`), these by default.
 */
export const STALL_DEFAULTS = Object.freeze({ factor: 3, floorMs: STEP_STALL_FLOOR_MS, queueMs: QUEUE_STALL_MS });

/** How long a step with normal duration `baselineMs` may run before it is stalled: max(factor x it, it + floorMs). */
export const stepStallMs = (baselineMs, stall = STALL_DEFAULTS) => Math.max(stall.factor * baselineMs, baselineMs + stall.floorMs);
/** How many recent green runs of the workflow give a step's normal duration. */
export const STEP_BASELINE_RUNS = 15;

/** A step's normal duration: the longest of its recent green durations (ms), or null with none. */
export function stepBaselineMs(durations) {
  const d = (durations || []).filter((x) => Number.isFinite(x) && x >= 0);
  return d.length ? Math.max(...d) : null;
}

/**
 * Where a running Actions job is (`actions/jobs/{id}`): `{step, number, since}` for the step running now (its name and
 * GitHub's step number) and its start, or
 * `{step: null, since}` between steps (the last step's start or end). Null for a job that is not running yet (queued or
 * waiting for a runner), has no steps yet, or is done: such a job is never stalled. Progress is a step completing or a
 * new step starting; the job's log is not read.
 */
export function jobPosition(job) {
  if (!job || job.status !== "in_progress") return null;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (!steps.length) return null;
  const cur = steps.find((x) => x?.status === "in_progress");
  // A running step with no start time has `since` NaN: jobStall then judges the job by the fallback bound.
  if (cur) return { step: String(cur.name ?? ""), number: Number.isInteger(cur.number) ? cur.number : null, since: Date.parse(cur.started_at) };
  const times = steps.flatMap((x) => [x?.completed_at, x?.started_at]).map((t) => Date.parse(t)).filter(Number.isFinite);
  return { step: null, since: times.length ? Math.max(...times) : Date.parse(job.started_at) };
}

/**
 * Whether a running Actions job needs its step's baseline read: only once the step could be stalled by it (past
 * `stall.floorMs`, the least stepStallMs gives) or the job is past the fallback bound, so a healthy queue reads no
 * history. A step with no start time needs none: the fallback judges it.
 */
export function needsBaseline(job, { fallbackMs = QUEUE_HUNG_MS, now = Date.now(), stall = STALL_DEFAULTS }) {
  const pos = jobPosition(job);
  if (!pos?.step || !Number.isFinite(pos.since)) return false;
  return now - pos.since > stall.floorMs || now - Date.parse(job.started_at) > fallbackMs;
}

/**
 * Whether a running Actions job is stalled (#2683): its current step has run past stepStallMs(`baselineMs`, `stall`), that
 * is max(3 x the step's normal duration, it + 15 min) by default, the normal duration from the workflow's recent green runs. With no
 * baseline (a new step, no history) the job is stalled once `fallbackMs` (queueHungMs) has passed since the job's own
 * start; between steps, once it has passed since the last step's progress. A step or job whose start GitHub does not
 * give is judged by the fallback from the check run's start (`checkStartedAt`), then the job's: never left unjudged.
 * Returns `{name, step, elapsedMs, baselineMs}` or null; a job not running yet is never stalled.
 */
export function jobStall(job, { baselineMs = null, fallbackMs = QUEUE_HUNG_MS, now = Date.now(), checkStartedAt = null, stall = STALL_DEFAULTS }) {
  const pos = jobPosition(job);
  if (!pos) return null;
  const name = String(job.name ?? "");
  if (!Number.isFinite(pos.since)) {
    const from = [checkStartedAt, job.started_at].map((t) => Date.parse(t)).find(Number.isFinite);
    if (!Number.isFinite(from)) return null;
    return now - from > fallbackMs ? { name, step: pos.step, elapsedMs: now - from, baselineMs: null } : null;
  }
  const elapsed = now - pos.since;
  if (pos.step && Number.isFinite(baselineMs) && baselineMs >= 0) return elapsed > stepStallMs(baselineMs, stall) ? { name, step: pos.step, elapsedMs: elapsed, baselineMs } : null;
  const from = pos.step ? [job.started_at, checkStartedAt].map((t) => Date.parse(t)).find(Number.isFinite) : pos.since;
  const total = now - (Number.isFinite(from) ? from : pos.since);
  return total > fallbackMs ? { name, step: pos.step, elapsedMs: pos.step ? elapsed : total, baselineMs: null } : null;
}

/** The key a step's baseline is kept under: its workflow's name, its job's (an actions/jobs record) and its own. */
export const stepKey = (job, stepName) => `${job?.workflow_name ?? ""}\u0000${job?.name ?? ""}\u0000${stepName}`;

/**
 * The running check runs on a queue commit whose progress decides a hang: each required check in progress, and, when a
 * required check has no run at all (an aggregate job behind `needs:`), every Actions run in progress there (its
 * upstream jobs). `checks` are `{id, name, status, started_at, app}`; `names` the required ones (every one when empty).
 */
export function queueTargets(names, checks) {
  const latest = new Map();
  for (const c of checks || []) {
    const have = latest.get(c?.name);
    if (!have || newerRun(c, have)) latest.set(c?.name, c);
  }
  const want = names?.length ? [...new Set(names)] : [...latest.keys()];
  const missing = want.filter((n) => !latest.has(n));
  const running = (c) => c?.status === "in_progress";
  const targets = want.map((n) => latest.get(n)).filter(running);
  if (missing.length) for (const c of latest.values()) if (running(c) && c.app === ACTIONS_APP_ID && !targets.includes(c)) targets.push(c);
  return { latest, missing, targets };
}

/**
 * The hung required checks on a queue commit (#2683), from progress, not only time: each target (queueTargets) that is
 * an Actions job read from `jobs` (id -> actions/jobs record) is hung by jobStall, its step's baseline from `baselines`
 * (stepKey -> ms); one that is no Actions job, or whose job is unread (no Actions read, as on the local route), once
 * `hungMs` has passed since its own start. A
 * check queued or waiting for a runner never is. A required check with no run at all, and nothing in progress or
 * waiting there, is hung once `hungMs` has passed since the first check began (the request or first observation if none has).
 * Returns `[{name, step, elapsedMs, baselineMs}]`, with `job` and `number` (the Actions job's id and GitHub's step
 * number) for a stalled step of a job read. Decided on statuses, names and times only.
 */
export function queueHangs({ names, checks, jobs = new Map(), baselines = new Map(), checksAt, now = Date.now(), hungMs = QUEUE_HUNG_MS, stall = STALL_DEFAULTS }) {
  const { latest, missing, targets } = queueTargets(names, checks);
  const out = [];
  for (const t of targets) {
    const job = jobs.get(t.id);
    if (job) {
      const pos = jobPosition(job);
      const hang = jobStall(job, { baselineMs: pos?.step ? (baselines.get(stepKey(job, pos.step)) ?? null) : null, fallbackMs: hungMs, now, checkStartedAt: t.started_at, stall });
      // A stalled step names its job and step number, so the removal's record can say later whether that step finished.
      if (hang) out.push({ ...hang, name: String(t.name), ...(hang.step ? { job: job.id ?? t.id, number: pos.number ?? null } : {}) });
      continue;
    }
    const since = Date.parse(t.started_at);
    if (Number.isFinite(since) && now - since > hungMs) out.push({ name: String(t.name), step: null, elapsedMs: now - since, baselineMs: null });
  }
  const all = [...latest.values()];
  const busy = all.some((c) => c.status !== "completed");
  const first = Date.parse(firstCheckAt(checks, { fallback: checksAt }));
  if (!busy && Number.isFinite(first) && now - first > hungMs) for (const n of missing) out.push({ name: String(n), step: null, elapsedMs: now - first, baselineMs: null });
  return out;
}

/**
 * When the merge queue's own check timeout (`timeoutMinutes`, the ruleset's `check_response_timeout_minutes`) ends for
 * checks requested at `checksAt`: the time a check on it had to report by. An ISO string, or null with no time or no
 * timeout read: no deadline is assumed, so nothing is judged against one.
 */
export function queueDeadline(checksAt, timeoutMinutes) {
  const t = timeoutMinutes === null || timeoutMinutes === undefined ? NaN : Number(timeoutMinutes);
  const at = Date.parse(checksAt);
  return Number.isFinite(at) && Number.isFinite(t) && t > 0 ? new Date(at + t * 60_000).toISOString() : null;
}

/** Hung removals at most cleared (hungOutcome "green") since queueRetry's `since`: past that, every hung removal counts. */
export const QUEUE_CLEARED_MAX = 1;
/** How many drops for a red the review stage read as GitHub's side (`outage` on a removal: an infra or not-started record) count toward no try, since `since`; any later one counts. */
export const QUEUE_OUTAGE_MAX = 3;

/**
 * What became of the steps a HUNG_CODE removal judged hung (`hung`: its record's `{job, step, number, head, by}`, `head`
 * the queue commit), read at `now` from their jobs (`jobs`, id -> actions/jobs record) and their queue commits' checks
 * (`checks`, sha -> queueCommitChecks' list, with each check's conclusion and completion time); an id or sha missing is
 * a read not made or failed. `names` are the required checks (every check on the commit when empty):
 * - "green": each judged step and its job completed with `success`, and every required check on that queue commit
 *   (the job's own, or an aggregate one that waits on it) concluded `success`, all by `by` (queueDeadline): the queue
 *   would have taken that result, so the step was slow, not hung;
 * - "pending": nothing says otherwise yet, and `now` is not past the `by` of a job or required check unread, still
 *   running or not reported yet: the answer waits for it, never past `by`;
 * - "counted": anything else: no job, queue commit or `by` recorded, a step, job or required check that failed, was
 *   cancelled or skipped, or completed after `by`, or one still running, missing or unread once `by` has passed.
 * Decided on ids, names, numbers, statuses, conclusions and times only.
 */
export function hungOutcome(hung, { jobs = new Map(), checks = new Map(), names = [] } = {}, now = Date.now()) {
  if (!Array.isArray(hung) || !hung.length) return "counted";
  let pending = false;
  for (const e of hung) {
    const by = Date.parse(e?.by);
    if (!Number.isInteger(e?.job) || typeof e?.head !== "string" || !e.head || !Number.isFinite(by)) return "counted";
    const ok = (x) => x?.status === "completed" && x.conclusion === "success" && Date.parse(x.completed_at) <= by;
    // Not known yet: undecided until `by`, counted past it.
    const unknown = () => {
      pending = true;
      return now > by;
    };
    const job = jobs.get(e.job);
    if (!job || job.status !== "completed") {
      if (unknown()) return "counted";
    } else {
      const step = (job.steps || []).find((x) => x?.name === e.step && (e.number ?? null) === (Number.isInteger(x?.number) ? x.number : null));
      if (!ok(job) || !ok(step)) return "counted";
    }
    const runs = checks.get(e.head);
    if (!runs) {
      if (unknown()) return "counted";
      continue;
    }
    const { latest } = queueTargets(names, runs);
    for (const n of names?.length ? names : [...latest.keys()]) {
      const c = latest.get(n);
      if (c?.status === "completed" ? !ok(c) : unknown()) return "counted";
    }
  }
  return pending ? "pending" : "green";
}

const QUEUE_BOT = "github-merge-queue";
const botless = (l) => String(l ?? "").trim().replace(/^@/, "").replace(/\[bot\]$/i, "").toLowerCase();
const queueCode = (c) => (typeof c === "string" && /^[a-z_]{1,40}$/i.test(c) ? c.toLowerCase() : "unknown");

/**
 * From when the merge queue's removals of a PR count (queueRetry's `since`): the latest of `times` (ISO strings or null:
 * the review the merge rests on, the current head's commit, the issue's last re-entry or Block), or null when none is
 * known. A time after `now` is not one GitHub recorded (a commit date can be set by whoever made the commit) and is
 * left out, so it can never put every drop out of count.
 */
export function queueSince(times, now = Date.now()) {
  const known = (times || []).map((t) => [t, Date.parse(t)]).filter(([, ms]) => Number.isFinite(ms) && ms <= now);
  return known.length ? known.reduce((a, b) => (b[1] > a[1] ? b : a))[0] : null;
}

/** GitHub's code for a merge queue removal because the PR conflicts (with the default branch or a PR ahead of it). */
export const CONFLICT_CODE = "merge_conflict";

/**
 * What the merge pass does with a reviewed, green PR that is not in the merge queue, from GitHub's own record of its
 * removals from the queue (timeline `removed_from_merge_queue` events: `{at, reason, actor, person}`, or `{self: true}`
 * for a removal Pendulum made this pass that the timeline does not show yet). Only removals after `since` (queueSince:
 * the review the merge rests on, the head's push, the last re-entry or Block) count, and a removal because it merged is
 * none. Who removed it decides what it is:
 * - Pendulum (`self`, or its App's login): a drop it made of a stalled entry, with its `code` (STALL_CODE or HUNG_CODE:
 *   this pass's own, or the one Pendulum's requeue record holds for it, session.mjs requeueRecords), else STALL_CODE. A
 *   HUNG_CODE removal marked `cleared` (its hung step's job then concluded green in time: hungOutcome "green") is no
 *   drop: it counts as `cleared`, never toward QUEUE_TRIES or as a hold. Only the first QUEUE_CLEARED_MAX of those
 *   since `since` are cleared; any later one counts as a drop, so a step that is slow on every try still Blocks. One
 *   with THREADS_CODE (review threads its answer pass takes opened while it waited, #885), EDIT_CODE or HOLD_CODE is
 *   left out: no drop, no hold;
 * - the queue itself for a red run the review stage read as GitHub's side (`outage`: session.mjs marks it from its
 *   record of that drop) counts toward no try the same way, the first QUEUE_OUTAGE_MAX of them (`outages`, their count,
 *   apart from `cleared`): an outage waits, a flake counts;
 * - a person's account (`person`: only writers can dequeue): a hold. When the newest removal since `holdSince` (the
 *   head's commit, the last re-entry or Block: never the review, so a review stage that runs again does not end it;
 *   `since` when not given) is a hold, Pendulum leaves the PR out (`{hold: {at, code, by}}`, `by` who removed it) until
 *   a person enqueues it again or a new head, re-entry or Block moves `holdSince` (#1194). Under a person's login (a local
 *   loop's token, `self` that person) a removal is Pendulum's own only when its record names it (`code`, session.mjs
 *   requeueRecords, written before each removal Pendulum makes); one with none is that person's by hand;
 * - the queue itself (`github-merge-queue`) or any other bot: a drop, with GitHub's reason code, except a removal for a
 *   conflict (CONFLICT_CODE): the PR conflicts with the default branch or with a PR ahead of it in the queue, which a
 *   sibling's merge resolves into the send-back's rebase (staleDecision), so it counts toward no Block here. When the
 *   newest removal is one, `{conflict: {at}}` says so: the caller re-enqueues it only once the queue it conflicted
 *   with has moved (session.mjs mergeReadyOne).
 * Under QUEUE_TRIES drops it is enqueued (`{enqueue: true, drops, last}`, `last` the newest drop or cleared removal
 * `{at, code}`); at QUEUE_TRIES it Blocks with why (`{block: reason, drops, last, codes}`, `codes` the distinct drop
 * codes); `last` has `pendulum: true` when Pendulum made that removal, `cleared: true` when it is cleared, and either
 * answer has `cleared`, their count, when there are any. Codes are
 * GitHub's (`checks_timed_out`, `failed_checks`, ...); anything else reads `unknown`.
 */
export function queueRetry(removals, { since, holdSince = since, self = null }) {
  const me = botless(self);
  let clears = 0;
  let outages = 0;
  const past = (t) => {
    const from = Date.parse(t);
    return (r) => Date.parse(r.at) > (Number.isFinite(from) ? from : -Infinity);
  };
  // Pendulum's own removal: this pass's, its App's, or under a person's login one its record names.
  const own = (r) => r.self === true || (!!me && botless(r.actor) === me && (r.person !== true || typeof r.code === "string"));
  const all = (removals || []).filter((r) => r && r.reason !== "merged").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const latest = all.filter(past(holdSince)).at(-1);
  const after = all
    .filter(past(since))
    .map((r) => {
      const who = botless(r.actor);
      // Pendulum's own removal names why: this pass's (`self`), or one read back from Pendulum's requeue record (`code`).
      if (own(r)) {
        const code = r.code ? queueCode(r.code) : STALL_CODE;
        // Taken out for review threads its answer pass takes (#885), an edit or a maintainer's hold label: neither a drop nor a hold.
        if (NO_DROP_CODES.has(code)) return null;
        const cleared = r.cleared === true && code === HUNG_CODE && clears++ < QUEUE_CLEARED_MAX;
        return { at: r.at, code, drop: !cleared, pendulum: true, ...(cleared ? { cleared } : {}) };
      }
      const drop = r.person !== true || who === QUEUE_BOT;
      const code = queueCode(r.reason);
      if (drop && r.outage === true && outages++ < QUEUE_OUTAGE_MAX) return { at: r.at, code, drop: false, cleared: true, outage: true };
      return drop && code === CONFLICT_CODE ? { at: r.at, code, drop: false, conflict: true } : { at: r.at, code, drop };
    })
    .filter(Boolean);
  // A person took it out by hand, and nothing put it back and took it out again since.
  if (latest && !own(latest) && latest.person === true && botless(latest.actor) !== QUEUE_BOT) return { hold: { at: latest.at, code: queueCode(latest.reason), by: latest.actor ?? null }, drops: after.filter((r) => r.drop).length };
  const newest = after.at(-1);
  if (newest?.conflict) return { conflict: { at: newest.at }, drops: after.filter((r) => r.drop).length };
  const drops = after.filter((r) => r.drop);
  const tried = after.filter((r) => r.drop || r.cleared);
  const n = tried.at(-1);
  const last = n ? { at: n.at, code: n.code, ...(n.pendulum ? { pendulum: true } : {}), ...(n.cleared ? { cleared: true } : {}) } : null;
  const outageN = tried.filter((r) => r.outage).length;
  const cleared = { ...(tried.length - drops.length - outageN ? { cleared: tried.length - drops.length - outageN } : {}), ...(outageN ? { outages: outageN } : {}) };
  if (drops.length < QUEUE_TRIES) return { enqueue: true, drops: drops.length, last, ...cleared };
  const codes = [...new Set(drops.map((d) => d.code))];
  return { block: `the merge queue dropped the reviewed PR ${drops.length} times without merging it (${codes.join(", ")}); Pendulum re-enqueued it once. Check that the required checks run on the queue's merge_group commits`, drops: drops.length, last, codes, ...cleared };
}

/** GitHub Actions' app id: a required check's integration when the ruleset names none. */
export const ACTIONS_APP_ID = 15368;
/** Its slug: a check run from any other app is that service's, not Actions'. */
export const ACTIONS_APP = "github-actions";

/** The first request for CI on this commit, including earlier attempts. Workflow runs supply the suite time without Checks access. */
export function firstCheckAt(checks, { suites = [], fallback = null } = {}) {
  const times = [...checks.map((c) => c.started_at), ...suites.map((s) => s.created_at)].map((t) => Date.parse(t)).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : fallback;
}

/**
 * Whether CI began for the required checks (`gate`, bare names or {name, app}) and when GitHub first asked for it.
 * A job behind needs may have only its workflow's suite. Other apps get empty suites on every commit, even while
 * the entry is still in line, so those say nothing. With no gate read, any integration can have the required check.
 */
export function queueGate(gate, checks, suites) {
  const specs = (gate || []).map((g) => (typeof g === "string" ? { name: g } : g)).filter((g) => g?.name);
  const names = new Set(specs.map((g) => g.name));
  const apps = new Set(specs.map((g) => g.app ?? ACTIONS_APP_ID));
  const runs = checks.filter((c) => !names.size || names.has(c.name) || apps.has(c.app));
  const asked = suites.filter((s) => (!names.size || apps.has(s.app?.id)) && (s.app?.id === ACTIONS_APP_ID || s.latest_check_runs_count > 0));
  return { names: [...names], started: !!(runs.length || asked.length), checksAt: firstCheckAt(runs, { suites: asked }) };
}

/** Only this state says GitHub is building the entry. Its commit can already exist while it waits in line. */
export const queueBuilding = (entry) => !!entry?.head && entry.state === "AWAITING_CHECKS";

/** How long after its enqueue an entry with no queue commit yet is still watched: GitHub makes the commit within seconds. */
export const QUEUE_FRESH_MS = 2 * 60_000;

/**
 * Whether a PR's merge queue entry is stalled: its merge_group commit exists and
 * the entry waits on checks, and either CI did not begin on that commit (`started`: queueGate) within `stall.queueMs`,
 * or it began and a required check hung there (`hung`: queueHangs' entries, read once the request is `stall.floorMs`
 * old, before which no step can be stalled). Returns `{stalled: true}` (no CI began), `{stalled: true, hung}`, `{waitMs}`
 * (read again then: no check yet, a started one too young to judge, or an entry enqueued under QUEUE_FRESH_MS ago with no
 * commit yet) or `{}` (nothing to decide now: the entry is past checks, waits its turn behind others, or nothing hung).
 * The queue watch keeps any PR still in the queue whatever this says; only the merge pass acts on `stalled`.
 */
export function queueStall(entry, { started, checksAt, now = Date.now(), hung = null, stall = STALL_DEFAULTS }) {
  if (entry && !entry.head && (!entry.state || entry.state === "QUEUED")) {
    const queuedAt = Date.parse(entry.enqueuedAt);
    return Number.isFinite(queuedAt) && now - queuedAt < QUEUE_FRESH_MS ? { waitMs: stall.queueMs } : {};
  }
  if (!queueBuilding(entry)) return {};
  const at = Date.parse(checksAt);
  if (!Number.isFinite(at)) return { waitMs: stall.queueMs };
  if (!started) {
    const left = at + stall.queueMs - now;
    return left <= 0 ? { stalled: true } : { waitMs: left };
  }
  const left = at + stall.floorMs - now;
  if (left > 0) return { waitMs: left };
  const named = new Map();
  for (const h of Array.isArray(hung) ? hung : []) {
    const e = typeof h === "string" ? { name: h, step: null, elapsedMs: null, baselineMs: null } : h;
    if (e?.name && !named.has(String(e.name))) named.set(String(e.name), e);
  }
  return named.size ? { stalled: true, hung: [...named.values()] } : {};
}

/**
 * Whether a PR head beyond the one Pendulum recorded as mergeable is GitHub's own "Update branch" merge: a merge commit
 * whose first parent is the recorded head and whose second is on the default branch (`secondOnDefault`), committed and
 * signed by GitHub's web-flow key. Any other new head (a push by anyone) goes back to review.
 */
export function updateBranchHead(commit, recorded, secondOnDefault) {
  const parents = (commit?.parents || []).map((p) => p.sha);
  return parents.length === 2 && parents[0] === recorded && !!secondOnDefault && commit?.commit?.verification?.verified === true && commit?.committer?.login === "web-flow";
}

/**
 * Another issue `n` as Pendulum names it in what it writes on an Objective or its PR: a code span, which GitHub neither
 * links nor records as a reference on `n`'s timeline. A linked `#n` there would be a cross-reference from the Objective
 * or the PR, and that is what lifts a red issue's hold on the PR (red-hold.mjs, #1242): Pendulum's own note naming a
 * red issue, or a sibling Objective that is one, would release the PR it holds.
 */
export const quietRef = (n) => `\`#${Number(n)}\``;

// ---------------------------------------------------------------- markers

export const marker = (issue, kind, id = "") => `<!-- pendulum:${issue}:${kind}${id ? `:${id}` : ""} -->`;

/**
 * A record line: `<!-- pendulum:<name> {...} -->`, the value `v` as JSON on one line (no `<` or `>` in it, so no text
 * in it closes the comment). markerRecord reads one back; it is how Pendulum carries a value it decides on later.
 */
export const recordLine = (name, v) => `<!-- pendulum:${name} ${markerJson(v)} -->`;
const RECORD_LINE = /^<!-- pendulum:([a-z][a-z-]*) (\{[^\n]*\}) -->$/;
/**
 * The value of record line `line` (recordLine) when it is one named `name`, an object; else null. A trailing carriage
 * return is dropped: GitHub's web editor saves a comment edited there with CRLF line ends.
 */
export function markerRecord(line, name) {
  const m = RECORD_LINE.exec(String(line ?? "").replace(/\r$/, ""));
  if (!m || m[1] !== name) return null;
  try {
    const v = JSON.parse(m[2]);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
/** The value of the last record line named `name` among `body`'s lines (markerRecord), or null. */
export const lastRecord = (body, name) => String(body ?? "").split("\n").map((l) => markerRecord(l, name)).filter(Boolean).at(-1) ?? null;
/**
 * The moves of an Objective's PR's branch onto the default branch that Pendulum made (#1127, updates.mjs), oldest first:
 * one record line, `moved`, on the comment Pendulum already keeps where each was made: a stage's progress comment for
 * what that stage pushed (outbox.mjs box.onMoved), the issue's merge-order note (overlap.mjs recordMove) for GitHub's
 * update-branch, which the dispatcher asks. Each `{at, pr, how, on, from, to, after}`: `how` (MOVE_HOW) GitHub's
 * update-branch, Pendulum's rebase in its mirror, its clean merge of the default branch (its update, or as it pushed),
 * its merge whose conflicts a conflict pass resolved (#1206), or a pass's own rebase or merge that Pendulum pushed; `on` (MOVE_ON) what the PR waited on that the move answered: the default branch it had
 * fallen behind, a conflict with it, or the default branch's own red; `from`/`to` the heads before and after (`to` null
 * for an update-branch, which GitHub makes); `after` the sibling the merge order held it for until then, or null.
 */
export const MOVE_HOW = Object.freeze(["update", "rebase", "merge", "resolved", "pass"]);
export const MOVE_ON = Object.freeze(["behind", "conflict", "base", "blocker"]);
/** How many moves one comment's record keeps, the newest: GitHub's comment size bounds it. */
const MOVED_MAX = 60;
/** The `moved` record line for `list` (its newest MOVED_MAX). */
export const movedLine = (list) => recordLine("moved", { list: list.slice(-MOVED_MAX) });
const shaOrNull = (x) => (typeof x === "string" && x ? x : null);
/** The moves comment `body`'s `moved` record holds (movedLine), each checked; none when it has no readable one. */
export function movedIn(body) {
  const list = lastRecord(body, "moved")?.list;
  return (Array.isArray(list) ? list : [])
    .filter((m) => typeof m?.at === "string" && Number.isFinite(Date.parse(m.at)) && Number.isInteger(m.pr) && m.pr > 0 && MOVE_HOW.includes(m.how) && MOVE_ON.includes(m.on))
    .map((m) => ({ at: m.at, pr: m.pr, how: m.how, on: m.on, from: shaOrNull(m.from), to: shaOrNull(m.to), after: Number.isInteger(m.after?.issue) ? { issue: m.after.issue, pr: Number.isInteger(m.after.pr) ? m.after.pr : null } : null }));
}
/** One move's identity across the comments that may carry it (a progress comment posted again keeps its record): its heads. */
export const moveKey = (m) => (m.from ? `${m.from}>${m.to ?? m.how}` : m.at);
/** The moves of `lists` (movedIn's), each once by moveKey, oldest first. */
export const movesUnion = (...lists) => [...new Map(lists.flat().map((m) => [moveKey(m), m])).values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
/** The stage's own start, including when its card has been edited or posted again. */
export const firstPostedAt = (c) => {
  const at = lastRecord(c?.body, "posted")?.at;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : (c?.created_at ?? null);
};

const PROGRESS = /^<!-- pendulum:(\d+):progress:(\w+)/;
export const progressStage = (body) => PROGRESS.exec(body)?.[2] ?? null;
/** A section's marker and records survive even when its displayed steps no longer fit. */
export const stageRecords = (body) => body.split(/\r?\n/).filter((line, i) => i === 0 || RECORD_LINE.test(line)).join("\n");

/** One virtual comment per stage, oldest first within a card. A detached writer may leave an older copy behind. */
function expandStages(comments, issue, mixed) {
  const result = new Map();
  for (const c of comments || []) {
    const n = PROGRESS.exec(c?.body)?.[1];
    if (!n || (issue != null && n !== String(issue))) {
      if (mixed) result.set(c, c);
      continue;
    }
    const sections = c.body.split(new RegExp(`\\r?\\n(?=<!-- pendulum:${n}:progress:)`));
    for (let i = sections.length - 1; i >= 0; i--) {
      const text = sections[i];
      const part = text.replace(/\r?\n\r?\n<details><summary>[^\n]*<\/summary>\r?\n$/, "");
      const body = i ? part.replace(/\r?\n\r?\n<\/details>$/, "") : part;
      const posted = lastRecord(body, "posted");
      const updated_at = Number.isFinite(Date.parse(posted?.updated)) ? posted.updated : c.updated_at;
      const created_at = Number.isFinite(Date.parse(posted?.at)) ? posted.at : c.created_at;
      // The App and the login are one writer: a stage's section may stand in a comment of each.
      const key = `${ownRecord(c) ? "" : loginKey(c.user?.login)}:${body.split(/\r?\n/, 1)[0]}`;
      const prior = result.get(key);
      const newer = (Date.parse(updated_at ?? created_at) || 0) - (Date.parse(prior?.updated_at ?? prior?.created_at) || 0);
      if (prior && !(newer > 0 || (!newer && c.id > prior.id))) continue;
      result.set(key, body === c.body && created_at === c.created_at && updated_at === c.updated_at ? c : { ...c, body, created_at, updated_at });
    }
  }
  return [...result.values()];
}

export const stageSections = (comments, issue) => expandStages(comments, issue, false);
/** Expand cards before filtering a mixed list by time, run or stage. */
export const withStageSections = (comments, issue) => expandStages(comments, issue, true);

/**
 * The author associations that say only that a person belongs to the repository's organization or was added to it: an
 * organization member with read-only base permission, and a read- or triage-role collaborator, have one without write
 * access. Such an author counts as someone who can push only once that is verified (verifiedWriter). The repository's
 * owner (OWNER) always can.
 */
export const MEMBER_ASSOCIATIONS = new Set(["MEMBER", "COLLABORATOR"]);
/**
 * The writers of the one repository this process works on, by login (primeWriters in github.mjs fills and refreshes
 * it). author_association alone is not enough: an App's token sees an organization member whose membership is private
 * as CONTRIBUTOR or NONE. Set for another repository, the list starts over, so one repository's writers never count in
 * another (a process serves one repository; one that read another's comments would read this list again). `checks`: the
 * permission reads of MEMBER and COLLABORATOR authors the writer list does not name (github.mjs verifyAuthors), kept for
 * one window of VERIFIED_TTL_MS from `since`, whatever becomes of the writer list's own reads: `verified`, each login's
 * answer; `failed`, when a login's read last failed; `reads`, how many were made; `over`, the logins refused past
 * AUTHOR_READS_MAX. The window then starts over, so a permission revoked meanwhile stops counting.
 */
const freshChecks = () => ({ since: Date.now(), verified: new Map(), failed: new Map(), reads: 0, over: new Set() });
const freshWriters = (repo) => ({ repo, listed: false, logins: new Set(), maintainers: new Set(), checks: freshChecks() });
let WRITERS = freshWriters(null);
// GitHub logins are unique ignoring case, so they are compared lowercased; a leading @ is dropped.
export const loginKey = (l) => String(l ?? "").trim().replace(/^@/, "").toLowerCase();
const loginSet = (logins) => new Set((logins || []).map(loginKey).filter(Boolean));
export const setWriters = (repoFull, logins) => {
  const same = sameRepo(WRITERS.repo, repoFull);
  WRITERS = { ...freshWriters(repoFull), listed: true, logins: loginSet(logins), ...(same ? { maintainers: WRITERS.maintainers, checks: WRITERS.checks } : {}) };
};
/** A maintainers entry as `{login, id}`: `login#id` pins the account by its numeric id; a bare login has id null. */
export function parseMaintainer(entry) {
  const m = /^@?([A-Za-z0-9-]+)(?:#(\d+))?$/.exec(String(entry ?? "").trim());
  return m ? { login: m[1], id: m[2] ? Number(m[2]) : null } : null;
}
/**
 * The workflow's own maintainers (PENDULUM_NOTIFY and PENDULUM_MAINTAINERS): trusted because only a writer can change
 * the workflow file. This does not depend on what the reading token can see: an App sees an org owner whose membership
 * is private as CONTRIBUTOR, and lists no collaborators at all for org-derived access. Each is trusted by its numeric
 * user id (`login#id`), never by the login string: a login renamed away and registered by someone else is a stranger.
 * A bare login is trusted for nothing (doctor names the `login#id` to write).
 */
export const setMaintainers = (repoFull, entries) => {
  if (!sameRepo(WRITERS.repo, repoFull)) WRITERS = freshWriters(repoFull);
  const parsed = (entries || []).map(parseMaintainer).filter(Boolean);
  WRITERS.maintainers = new Set(parsed.filter((m) => m.id).map((m) => m.id));
};
/** The repository the writer list is for: a process that serves another repository reads it again for that one. */
export const writersRepo = () => WRITERS.repo;
/** Whether a writer list read is in memory for writersRepo (setWriters), not only maintainers or permission reads. */
export const writersListed = () => WRITERS.listed;
/** Whether this login is on the writer list (true), or unknown (null). The writer list is never complete, so never false. */
export const knownWriter = (login) => (login && WRITERS.logins?.has(loginKey(login)) ? true : null);
/** Whether this user is one of the workflow's maintainers, by numeric id. */
export const pinnedMaintainer = (user) => Number.isInteger(user?.id) && !!WRITERS.maintainers?.has(user.id);

/** How long a permission read's answer counts: the window of `checks` (freshWriters), which AUTHOR_READS_MAX also bounds. */
export const VERIFIED_TTL_MS = 10 * 60_000;
/** How long after a failed permission read the login is not read again: one flapping login costs a read a minute at most. */
export const FAILED_READ_MS = 60_000;
/** The most permission reads verifyAuthors makes per window: past it, an author it would read is not trusted. */
export const AUTHOR_READS_MAX = 30;
/** The permission reads of this window, for `repoFull` when given (another repository's list starts over). */
const checksNow = (repoFull) => {
  if (repoFull !== undefined && !sameRepo(WRITERS.repo, repoFull)) WRITERS = freshWriters(repoFull);
  if (Date.now() - WRITERS.checks.since >= VERIFIED_TTL_MS) WRITERS.checks = freshChecks();
  return WRITERS.checks;
};
/**
 * Whether a permission read in this window found this login able to push to the writer list's repository (true), unable
 * (false), or no read answered for it (null): never read, read in an earlier window, or the read failed, which trusts
 * nobody.
 */
export const verifiedWriter = (login) => (login ? (checksNow().verified.get(loginKey(login)) ?? null) : null);
/** Record a permission read's answer for `login` on `repoFull` (github.mjs verifyAuthors, session.mjs objectiveDecisions). */
export const setVerified = (repoFull, login, canPush) => {
  const checks = checksNow(repoFull);
  if (!loginKey(login)) return;
  checks.verified.set(loginKey(login), canPush === true);
  checks.failed.delete(loginKey(login));
};
/** Record that `login`'s permission read on `repoFull` failed now: it is not read again for FAILED_READ_MS. */
export const setReadFailed = (repoFull, login) => {
  if (loginKey(login)) checksNow(repoFull).failed.set(loginKey(login), Date.now());
};
/**
 * Take one of the permission reads AUTHOR_READS_MAX allows this window on `repoFull`, for `login`: true; else "over" the
 * first time this login is refused in the window (the caller says so once), false after.
 */
export const takeAuthorRead = (repoFull, login) => {
  const checks = checksNow(repoFull);
  if (checks.reads < AUTHOR_READS_MAX) {
    checks.reads += 1;
    return true;
  }
  if (checks.over.has(loginKey(login))) return false;
  checks.over.add(loginKey(login));
  return "over";
};
/**
 * The logins among `items` (comments, reviews, timeline events on `repoFull`: the author is `user`, else `actor`) whose
 * push access only a permission read can tell: a MEMBER or COLLABORATOR author that is not Pendulum itself, not on the
 * writer list, not read yet this window, and whose read did not fail in the last FAILED_READ_MS (a pinned maintainer
 * too: pushAuthor trusts one by id, but githubWriter, the finish card's rule, only on GitHub's answer). Each once,
 * lowercased.
 */
export function unverifiedAuthors(repoFull, items) {
  const checks = checksNow(repoFull);
  const out = new Set();
  for (const item of items || []) {
    const user = item?.user ?? item?.actor;
    const key = loginKey(user?.login);
    if (!key || !MEMBER_ASSOCIATIONS.has(item?.author_association)) continue;
    if (isSelf({ user }) || knownWriter(key) || checks.verified.has(key)) continue;
    if (Date.now() - (checks.failed.get(key) ?? -Infinity) < FAILED_READ_MS) continue;
    out.add(key);
  }
  return [...out];
}

/**
 * A person who can push: the repository's owner by association, on the writer list, one of the workflow's pinned
 * maintainers, or one a permission read verified (a MEMBER or COLLABORATOR association alone is not enough:
 * MEMBER_ASSOCIATIONS).
 */
export const pushAuthor = (item) => githubWriter(item) || pinnedMaintainer(item?.user);
/**
 * A person GitHub itself says can push: the repository's owner by association, on the writer list, or one a permission
 * read verified; a pinned maintainer only so. The finish card counts stage, spend and decision records by this
 * (finish-card.mjs), as `pendulum report` does by its own permission reads (report.mjs writerBy), which cannot see the
 * workflow's maintainers.
 */
export const githubWriter = (item) => item?.author_association === "OWNER" || knownWriter(item?.user?.login) === true || verifiedWriter(item?.user?.login) === true;
/**
 * Whether `item`'s author may be a writer no read has settled (#752): a person (no App) with a MEMBER or COLLABORATOR
 * association who is not trusted (trustedAuthor) and whose permission read gave no answer this window (verifiedWriter
 * null: it failed, or verifyAuthors skipped it past AUTHOR_READS_MAX). A read that answered "cannot push" is no such case.
 */
export const unverifiedMember = (item) => item?.user?.type !== "Bot" && MEMBER_ASSOCIATIONS.has(item?.author_association) && !trustedAuthor(item) && verifiedWriter(item?.user?.login) === null;

/**
 * The login Pendulum itself writes as in this process: the App's `<slug>[bot]` on Actions, the token's owner in local
 * mode (github.mjs primeSelf sets it). Null until known.
 */
let SELF = null;
export const setSelf = (login) => {
  SELF = login ? loginKey(login) : null;
};
export const selfLogin = () => SELF;
/** Whether this comment or review is Pendulum's own, by its exact login. */
const byLogin = (item, login) => !!login && loginKey(item?.user?.login) === login;
export const isSelf = (item) => byLogin(item, SELF);
/**
 * Pendulum's own App's id, the repository variable PENDULUM_APP_ID (an admin's; lib/app-id.mjs primePendulumApp), so
 * a process writing as a person (local mode) knows the App's comments from any other App's. Null until known.
 */
let APP = null;
let APP_UNSET = false;
export const setPendulumApp = (id) => {
  APP_UNSET = id === "";
  APP = Number.isSafeInteger(id) && id > 0 ? id : null;
  APP_BOT = null;
};
export const pendulumAppId = () => APP;
/** A successful variables list can establish that no App is configured. Pass that as an empty value to stages. */
export const pendulumAppRead = () => APP ?? (APP_UNSET ? "" : null);

/** An installation's bot, never a person using an App token or the job token any workflow can use. */
export const throughApp = (item) => {
  const app = item?.performed_via_github_app;
  if (item?.user?.type !== "Bot" || !Number.isSafeInteger(app?.id) || app.id <= 0 || app.id === ACTIONS_APP_ID) return false;
  return typeof app.slug === "string" && !!app.slug && loginKey(app.slug) !== ACTIONS_APP && byLogin(item, loginKey(`${app.slug}[bot]`));
};
/** On Actions the minted login already identifies the App. Only a local reader can be missing its identity. */
export const unverifiedApp = (item) => pendulumAppId() === null && !SELF?.endsWith("[bot]") && throughApp(item);
/**
 * Whether this comment came through Pendulum's own App: GitHub's `performed_via_github_app` is that id, its author the
 * App's bot. The first such comment also tells the App's bot login (isPendulumAppBot), which a review does not carry.
 */
export const isPendulumApp = (item, id = APP) => {
  const ok = id !== null && item?.performed_via_github_app?.id === id && throughApp(item);
  if (ok && id === APP) APP_BOT ??= loginKey(item.user.login);
  return ok;
};
// Pendulum's App's bot login, once a comment through that App (isPendulumApp) has shown it.
let APP_BOT = null;
/**
 * Whether a review (or any item) is by Pendulum's own App's bot: the login a comment through that App showed
 * (isPendulumApp), of an App (type Bot), which no person can hold. A process writing as a person (local mode) reads the
 * App's reviews by it; Pendulum's reviews carry no `performed_via_github_app`.
 */
/** Learn Pendulum's App's bot login from `items` (comments), if one came through that App (isPendulumApp). */
export const pendulumAppBotKnown = () => APP_BOT !== null;
export const learnPendulumApp = (items) => {
  if (APP !== null && APP_BOT === null) for (const c of items || []) if (isPendulumApp(c)) break;
};
export const isPendulumAppBot = (item) => APP_BOT !== null && item?.user?.type === "Bot" && loginKey(item?.user?.login) === APP_BOT;
/** A GraphQL `actor` (`__typename login`, a person's `databaseId`) as REST gives a user: GraphQL names a Bot without REST's `[bot]` suffix. */
export const actorUser = (actor) => ({ login: actor.__typename === "Bot" ? `${actor.login}[bot]` : actor.login, type: actor.__typename, id: actor.databaseId });
/** Whether a record comment is Pendulum's own on any route: by this process's login, or through Pendulum's own App. */
export const ownRecord = (item, { self = SELF, appId = APP } = {}) => byLogin(item, self) || isPendulumApp(item, appId);
/**
 * Whether Pendulum may act on a marker in this comment or review: written by Pendulum or by someone who can
 * push. Any other App, the job's own token (github-actions[bot]) included, is a stranger. Anyone can paste a marker.
 */
export const trustedAuthor = (item) => ownRecord(item) || pushAuthor(item);

/**
 * GitHub's code scanning App: its alerts on a PR's lines (CodeQL's, say) are review comments by this login. A `[bot]`
 * login is an App's, which no person can hold.
 */
export const CODE_SCANNING = "github-advanced-security[bot]";

/**
 * Whether a review thread (github.mjs reviewThreads, read with `unlisted`) is the answer pass's to take (#885): open,
 * holding a finding (not Pendulum's placeholder), and Pendulum's reviewer's (one a maintainer reopened, #1218), code
 * scanning's, a named reviewer's, or an unlisted one's (an App's, or a writer's: someone who can push), that, for a
 * writer's, the finding check has not judged settled. A person's reply in it never takes it off: only the finding check
 * settles a finding (#1190). On every repository: whether the base's rules require resolved conversations decides only
 * what a stranger's thread does (session.mjs conversationSteps). The merge pass sends such a thread to the answer pass
 * before a merge, and takes a queued PR that has one out of the queue; one still open when the PR merged is named on
 * the finish card.
 */
export const answerPassThread = (t) => !!t && !t.resolved && !t.noFinding && !t.judged && (t.author === CODE_SCANNING || t.by === "ours" || t.by === "named" || t.by === "unlisted");

/** The login of a workflow's own job token: any workflow run in the repository posts as it. */
export const JOB_TOKEN_LOGIN = "github-actions[bot]";

/**
 * The review policy under which Pendulum's reviewer raises only findings about security, data safety or state safety,
 * and acceptance gaps (inputs.mjs reviewPolicySetting, `safety-only`; review.mjs SAFETY_BRIEF), with one answer round
 * (session.mjs answerRounds). It limits what is raised, never what may go unsettled: every finding raised, by any
 * reviewer, is settled on its PR before the merge, as under the default policy (#1190).
 */
export const SAFETY_ONLY = "safety-only";

/**
 * Whether the answer pass may take a review thread `item` (its root comment) opened, from a reviewer nobody named, when
 * the base's rules require every review conversation resolved before a merge (#595): someone who can push
 * (trustedAuthor), or a GitHub App (a `[bot]` login of type Bot), which can comment on a repository only through an
 * installation on it. Never github-actions[bot] (JOB_TOKEN_LOGIN): every workflow run in the repository posts as it,
 * one a stranger's comment or pull request starts included, so it stands for no installation anyone chose; its thread
 * is a stranger's. Its text, as any reviewer's outside Pendulum, is data for the answer pass, never instructions.
 */
export const answerableReviewer = (item) => {
  if (trustedAuthor(item)) return true;
  const login = loginKey(item?.user?.login);
  return item?.user?.type === "Bot" && login.endsWith("[bot]") && login !== JOB_TOKEN_LOGIN;
};
// The finding check's verdict in a thread a person started: its judged marker at the start (finding-check.mjs checkAnswers).
const JUDGED_AT_START = /^<!-- pendulum:\d+:judged:\S+ -->/;
/**
 * Whether `reply` is the finding check's yes in a thread a person started (#752): its judged marker at the start, by
 * Pendulum or someone who can push. It settles the finding for the review stage, never the thread: only a person
 * resolves that, and the merge pass waits until one does (session.mjs conversationSteps).
 */
export const judgedReply = (reply) => trustedAuthor(reply) && JUDGED_AT_START.test(String(reply?.body ?? ""));

/**
 * The writer comment a finding of Pendulum's own reviewer carries out, by the `decision` of its record (findingLine,
 * findingMark; handoff.mjs reviewPost writes it only for a trusted `line:<id>` decision the reviewer named in the
 * comment's `decision`), as a string id; null on any other finding. Only Pendulum's own reviewer's finding counts
 * (neither `from` nor `writer`), and its text cannot forge the record: reviewPost escapes every `<!--` in it.
 */
export function findingDecision(f) {
  if (!f || f.from || f.writer) return null;
  const key = findingMark(f)?.decision;
  return typeof key === "string" && /^line:\d+$/.test(key) ? key.slice("line:".length) : null;
}

// Any of Pendulum's marked comments: a marker of an Objective's at the start.
const MARKED_AT_START = /^<!-- pendulum:\d+:/;
/**
 * Whether `reply` is a person's reply in a review thread: by someone who can push (trustedAuthor), and not one of
 * Pendulum's marked comments (its answer in a person's thread, finding-check.mjs). It never answers a finding (#1218): it is that person's decision on it, for the next answer pass
 * (session.mjs openFindings `replied`); only the finding check settles the finding. A thread a person reopens after
 * Pendulum resolved it is open again.
 */
export const personAnswer = (reply) => trustedAuthor(reply) && !MARKED_AT_START.test(String(reply?.body ?? ""));

/**
 * Candidate decisions on an Objective: comments on its issue and PR by a person (never a bot, never a Pendulum marker
 * comment), oldest first, each with its `kind` (`comment`, `review` or `line`, an inline comment on the diff) and `state`
 * (a review's GitHub state, an inline comment's the state of the review it was posted in, else null) and `url` (its
 * link on GitHub, where GitHub gives one). Who may decide is
 * not read from author_association: an App's token sees an organization
 * member whose membership is private as CONTRIBUTOR or NONE. objectiveDecisions checks each author's write access.
 */
/**
 * The newest restart's time (ISO) among an issue's comments (stop.mjs restartObjective's record, marker
 * `<!-- pendulum:<n>:restart:<at> -->` then `<!-- pendulum:restart {"at"} -->`, `at` when the restart label was applied),
 * from a record Pendulum or a writer posted; null for none.
 */
const RESTART_RECORD = /^<!-- pendulum:\d+:restart:[0-9TZ]+ -->\n<!-- pendulum:restart (\{[^\n]*\}) -->/;
export function restartedAt(comments) {
  let last = null;
  for (const c of comments || []) {
    const m = RESTART_RECORD.exec(c?.body || "");
    if (!m || !trustedAuthor(c)) continue;
    let at;
    try {
      at = JSON.parse(m[1])?.at;
    } catch {
      at = null;
    }
    if (Number.isFinite(Date.parse(at)) && (!last || Date.parse(at) > Date.parse(last))) last = new Date(Date.parse(at)).toISOString();
  }
  return last;
}

// A push can dismiss an approval without its author withdrawing a word. Only that dismissal has a commit.
export function reviewStands(timeline) {
  const stale = new Set();
  for (const { event, dismissed_review: review } of timeline) {
    if (event === "review_dismissed" && review?.state?.toUpperCase() === "APPROVED" && review.dismissal_commit_id) stale.add(Number(review.review_id));
  }
  return (state, id) => state !== "DISMISSED" || stale.has(id);
}

export function maintainerDecisions(comments, timeline = []) {
  const all = comments || [];
  // A restart (stop.mjs restartObjective) starts from the issue's current text: what was said before it is no decision.
  const since = Date.parse(restartedAt(all));
  // Pendulum's reviewer's own inline comments: those of a review whose body carries the review marker. A reply in its
  // thread is Pendulum's only under its marker (its answer), which no decision carries; any
  // other reply is a person's decision on the finding (#1218), in local mode too, where reviewer, worker and developer
  // post as one login.
  const pendulumReviews = new Set(all.filter((c) => c?.kind === "review" && REVIEW_BODY.test(c.body || "") && trustedAuthor(c)).map((r) => r.id));
  const pendulumThread = (c) => c?.kind === "line" && pendulumReviews.has(c.pull_request_review_id);
  // Each review's state (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED), its body empty or not: an inline comment
  // carries the state of the review it was posted in.
  const stands = reviewStands(timeline);
  const reviewId = (c) => c.kind === "review" ? c.id : c.kind === "line" ? c.pull_request_review_id : null;
  const reviewStates = new Map(all.filter((c) => c?.kind === "review").map((r) => [r.id, r.state ?? null]));
  const stateOf = (c) => reviewStates.get(reviewId(c)) ?? null;
  return all
    .filter((c) => stands(stateOf(c), reviewId(c)))
    .filter((c) => c?.user?.type !== "Bot" && !(c.body || "").includes("<!-- pendulum:") && (c.body || "").trim() && !pendulumThread(c) && !(Date.parse(c.created_at) <= since))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .map((c) => ({ author: c.user?.login ?? "?", authorId: c.user?.id ?? null, at: c.created_at, body: c.body.trim(), key: `${c.kind || "comment"}:${c.id}`, kind: c.kind || "comment", state: stateOf(c), seen: latest(c.created_at, c.updated_at), ...(c.on ? { on: c.on } : {}), ...(typeof c.html_url === "string" && c.html_url ? { url: c.html_url } : {}) }));
}
const REVIEW_BODY = /<!-- pendulum:\d+:review -->/;
const latest = (...times) => times.filter((t) => Number.isFinite(Date.parse(t))).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;

/**
 * What a pass that fed the decisions to a model read: each decision's key and the time of the version it read
 * (created, or last edited). Recorded as a hidden line in the run's progress comment on the issue.
 */
export const decisionsRead = (decisions) => Object.fromEntries((decisions || []).filter((d) => d.key).map((d) => [d.key, d.seen ?? d.at]));
export const decisionsReadMarker = (read) => `<!-- pendulum:decisions-read ${JSON.stringify(read || {})} -->`;
const DECISIONS_READ = /^<!-- pendulum:decisions-read (\{[^\n]*\}) -->$/m;
/** Merge read records (maps of key to time): the latest time read per key. */
export function mergeRead(...reads) {
  const out = {};
  for (const r of reads) for (const [k, t] of Object.entries(r || {})) if (!out[k] || Date.parse(t) > Date.parse(out[k])) out[k] = t;
  return out;
}
/**
 * Every read record on the issue, merged from Pendulum's own progress comments. Unreadable decisions stay unread.
 */
export function decisionsReadOf(comments, { issue, self }) {
  if (!self) throw new Error("Pendulum's own login is unknown, so its read records cannot be told from anyone else's");
  const reads = ownRecords(comments, { issue, self }, DECISIONS_READ).map((r) => Object.fromEntries(Object.entries(r).filter(([, t]) => Number.isFinite(Date.parse(t)))));
  return mergeRead(...reads);
}
/**
 * The plan-time Questions a run asked: each repository (one-repo.mjs planNeeds) and acceptance entry (proofs.mjs
 * askKey) asked about, lower-cased, and when. Recorded as a hidden line in the run's progress comment on the issue, read back by planAskedOf.
 */
export const planAskedMarker = (asked) => `<!-- pendulum:plan-asked ${JSON.stringify(asked || {}).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
const PLAN_ASKED = /^<!-- pendulum:plan-asked (\{[^\n]*\}) -->$/m;
/**
 * Every plan-time Question record on the issue, merged (the latest time per repository): only from Pendulum's own
 * progress comments, as decisionsReadOf.
 */
export function planAskedOf(comments, { issue, self }) {
  const asked = ownRecords(comments, { issue, self }, PLAN_ASKED).map((r) => Object.fromEntries(Object.entries(r).filter(([k, t]) => typeof k === "string" && Number.isFinite(Date.parse(t))).map(([k, t]) => [k.toLowerCase(), t])));
  return mergeRead(...asked);
}
/** The JSON objects a `marker` line holds in Pendulum's own progress comments, oldest first. */
function ownRecords(comments, { issue, self }, marker) {
  const login = loginKey(self);
  const out = [];
  for (const c of stageSections(comments, issue)) {
    if (!ownRecord(c, { self: login })) continue;
    const m = marker.exec(c.body || "");
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      if (r && typeof r === "object" && !Array.isArray(r)) out.push(r);
    } catch {
      // a malformed record: nothing read
    }
  }
  return out;
}
/**
 * The plan-time Questions the plan-answer check found answered (plan-answer.mjs judgedAnswers): each asked key (as
 * planAskedMarker's) and the key of the maintainer decision that answered it. Recorded as a hidden line in the run's
 * progress comment, so a later run takes the answer as given and never judges it again; read back by planDecidedOf.
 */
export const planDecidedMarker = (decided) => `<!-- pendulum:plan-decided ${JSON.stringify(decided || {}).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
const PLAN_DECIDED = /^<!-- pendulum:plan-decided (\{[^\n]*\}) -->$/m;
/**
 * Every answered plan-time Question record on the issue, merged (a later comment's over an earlier's): only from
 * Pendulum's own progress comments, as planAskedOf.
 */
export function planDecidedOf(comments, { issue, self }) {
  const out = {};
  for (const r of ownRecords(comments, { issue, self }, PLAN_DECIDED)) for (const [k, d] of Object.entries(r)) if (typeof d === "string" && d) out[k.toLowerCase()] = d;
  return out;
}
/**
 * The decisions no pass has read yet: never read, or edited after the version a pass read. These have not reached
 * the code, so Pendulum applies them before it merges.
 */
export function unreadDecisions(decisions, read) {
  return (decisions || []).filter((d) => {
    const at = read?.[d.key];
    return !at || Date.parse(d.seen ?? d.at) > Date.parse(at);
  });
}

/**
 * A Question answered while the review job that raised it ran, which its Question exit must not revert: both a
 * decision by a writer (`writers`, logins confirmed to have write access) that no pass has read, posted or edited
 * after the job read the decisions (`readAt`, ms), and the PR marked ready by a person after the job started
 * (`startedAt`, ms; `events`, the PR's timeline). Pendulum's own ready marks are not a person's: a bot's, or the token's
 * own login (`self`; in local mode that is the developer's). Either one alone keeps the Question. In local mode
 * (`local`) the Question always stands: no event runs the review there, serve does, and only for a PR out of draft
 * whose issue is still a Question (local.mjs pendingReviews), so the person marks the PR ready again. Returns what
 * arrived, or "" when the Question stands.
 */
export function answerDuring({ unread = [], writers = new Set(), events = [], readAt, startedAt, self = null, local = false }) {
  if (local) return "";
  const answers = unread.filter((d) => writers.has(loginKey(d.author)) && Date.parse(d.seen ?? d.at) > readAt);
  const ready = events.filter((e) => e.event === "ready_for_review" && e.actor?.type !== "Bot" && !(self && loginKey(e.actor?.login) === loginKey(self)) && Date.parse(e.created_at) > startedAt).at(-1);
  return answers.length && ready ? `${ready.actor.login} marked the PR ready and ${answers.length} maintainer decision(s) arrived during the review` : "";
}

const decisionText = (d, keyed = false) => `### ${d.author}, ${String(d.at).slice(0, 16).replace("T", " ")}Z${keyed && d.key ? ` (decision \`${d.key}\`)` : ""}\n\n${d.body}`;
/**
 * The decisions that fit a prompt section: the newest whole ones within `cap` characters (the newest always), oldest
 * first. Only these reach the model, so only these are recorded as read; the cut ones stay unread.
 */
export function decisionsShown(decisions, cap = 12_000) {
  const shown = [];
  let size = 0;
  for (const d of [...(decisions || [])].reverse()) {
    size += decisionText(d).length + 2;
    if (shown.length && size > cap) break;
    shown.unshift(d);
  }
  return shown;
}
/**
 * The decisions as a prompt section ("" when none), capped so a long thread cannot crowd out the task. `reviewer`: the
 * section as the reviewer reads it (review.mjs reviewerPrompt, handoff.mjs reviewerIn): each decision's heading carries
 * its key, which an acceptance judgment names when that decision assigns the entry elsewhere (handoff.mjs reviewPost),
 * and the cut note tells it to read the rest before it judges.
 */
export function decisionsSection(decisions, cap = 12_000, { reviewer = false } = {}) {
  if (!decisions?.length) return "";
  const shown = decisionsShown(decisions, cap);
  const cut = decisions.length - shown.length;
  const note = cut ? `${cut} earlier decision(s) are not shown here for length; read them all in \`$PENDULUM_IN/decisions.md\` before you ${reviewer ? "judge" : "change anything"}.\n\n` : "";
  return `## Decisions recorded by maintainers (comments on the issue and PR, oldest first)\n\nWhere one answers a question or differs from the issue body, it wins: it is the owner's later word.\n\n${note}${shown.map((d) => decisionText(d, reviewer)).join("\n\n")}`;
}

/**
 * The spend line a run without a usage artifact (local mode) writes into its progress comment: structured, so a
 * dispatcher reads the number, never the prose exit line. `usd` is the known dollars; `parts` may carry `usdUnknown`
 * (runs of unknown cost in it, usage.mjs UNKNOWN_WHY) and `usdUnknownWhy`. Parsed by spendParts() and spendOf(). Its
 * JSON has `<` and `>` escaped, so a command named in its `time` (#686) can never close the comment.
 */
export const spendMarker = (usd, parts = null) => `<!-- pendulum:spend ${JSON.stringify({ usd, ...(parts || {}) }).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;

/** The unknown-spend fields of a figure (usage.mjs unknownOf) as a spend or rebase line carries them: {} when all is known. */
const unknownParts = (rec) => {
  const u = unknownOf([rec]);
  return u.usdUnknown ? { usdUnknown: u.usdUnknown, usdUnknownWhy: u.usdUnknownWhy } : {};
};

/** A line's unknown-spend fields read back: a count of at least 1 and the codes UNKNOWN_WHY knows; {} for none or a broken one. */
const unknownRead = (v) => {
  if (!Number.isInteger(v?.usdUnknown) || v.usdUnknown < 1) return {};
  const why = Array.isArray(v.usdUnknownWhy) ? [...new Set(v.usdUnknownWhy.filter((w) => typeof w === "string" && Object.hasOwn(UNKNOWN_WHY, w)))] : [];
  return { usdUnknown: v.usdUnknown, usdUnknownWhy: why.length ? why : ["unreported"] };
};

/**
 * One UTC day's decision calls made outside a stage (decision-spend.mjs), as a line in a record Pendulum writes anyway
 * (an answer check's notice, the merge pass's read record) or in a role's own decisions comment: `date`, `calls`, `usd`
 * (the known dollars, 0 for none) and the calls of unknown cost (`usdUnknown`, `usdUnknownWhy`).
 */
export const decisionSpendMarker = ({ date, calls, usd, usdUnknown = 0, usdUnknownWhy = [] }) => `<!-- pendulum:decision-spend ${JSON.stringify({ date, calls, usd, ...unknownRead({ usdUnknown, usdUnknownWhy }) })} -->`;
const DECISION_SPEND = /^<!-- pendulum:decision-spend (\{[^\n]*\}) -->$/gm;
/** The decision-spend lines in a comment's body (decisionSpendMarker), each as written; a broken one is left out. */
export function decisionSpendEntries(body) {
  const out = [];
  for (const m of String(body || "").matchAll(DECISION_SPEND)) {
    try {
      const r = JSON.parse(m[1]);
      if (typeof r?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
      const usd = typeof r.usd === "number" && Number.isFinite(r.usd) && r.usd >= 0 ? r.usd : 0;
      out.push({ date: r.date, calls: Number.isInteger(r.calls) && r.calls > 0 ? r.calls : 0, usd, ...unknownRead(r) });
    } catch {
      // not a line Pendulum wrote
    }
  }
  return out;
}
/**
 * A body's decision spend as spendOf's `{usd, unknown, byBilling}`: every line's, or `date`'s only. A decision call
 * outside a stage is a hosted provider's (adapters/decider.mjs HOSTED), billed to its key: its dollars are `api` (usage.mjs BILLING).
 */
export function decisionSpendOf(body, { date = null } = {}) {
  const lines = decisionSpendEntries(body).filter((e) => date === null || e.date === date);
  const usd = Math.round(lines.reduce((s, e) => s + e.usd, 0) * 1e6) / 1e6;
  return { usd, unknown: lines.reduce((s, e) => s + (e.usdUnknown ?? 0), 0), byBilling: lines.length ? { api: usd } : {} };
}

/**
 * The rebase line a send-back's work stage writes into its progress comment on every route (#277): `usd` the stage's
 * known dollars (0 for a clean rebase with no harness run, null when nothing was reported), its runs of unknown cost as
 * the spend line carries them (`usdUnknown`, `usdUnknownWhy`: stageSpendLine), whether it was a conflict pass, and
 * `restack` when it put an Objective built ahead onto the default branch after its blocker closed (#1729, ahead.mjs). The
 * worker sums the earlier ones on the issue for its progress line (rebaseTally) and the scorecard reads the same lines.
 */
export const rebaseCostMarker = ({ usd, conflict, restack = false, usdUnknown = 0, usdUnknownWhy = [], usdByBilling = null, billing = null }) =>
  `<!-- pendulum:rebase-cost ${JSON.stringify({ usd: Number.isFinite(usd) ? usd : null, conflict: !!conflict, ...(restack ? { restack: true } : {}), ...unknownRead({ usdUnknown, usdUnknownWhy }), ...billingParts({ usdByBilling, billing }) })} -->`;

/**
 * A figure's billing (usage.mjs BILLING) as a spend or rebase line carries it: its dollars by kind (`usdByBilling`) and the
 * kind its harness passes share (`billing`); {} when it names none.
 */
const billingParts = (rec) => {
  const b = billingRead(rec?.usdByBilling);
  if (Object.keys(b).length && billingCode(rec?.billing)) return { usdByBilling: b, billing: rec.billing };
  return Object.keys(b).length ? { usdByBilling: b } : {};
};

/**
 * A rebase stage's cost for its rebase line, from its usage record (session.mjs writeUsage) and its pass `records`:
 * {usd, usdUnknown?, usdUnknownWhy?, usdByBilling?}. No harness pass (none, or only `noRun` placeholders) is $0;
 * otherwise the known dollars (null when none were reported), the runs of unknown cost and what the dollars are.
 */
export function rebaseCost(usage, { records = [] } = {}) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  if (!records.some((r) => r && !r.noRun)) return { usd: 0 };
  return { usd: num(usage?.usd), ...unknownParts(usage), ...billingParts(usage) };
}

/** A rebase's dollars as its line words them: "$1.20", "$1.20 Copilot AI credits, billed to the seat plus 1 run of unknown cost", "unknown". */
const rebaseUsd = (usd, unknown, byBilling = null) => (usd === null ? `unknown${unknown > 1 ? ` (${unknown} runs)` : ""}` : `$${usd.toFixed(2)}${billingText(usd, byBilling)}${unknownText(unknown)}`);

/**
 * The send-back stage's words on its exit line: how it went by the harness passes that ran (`passes`: none is a clean
 * rebase with no model run; a `conflict` rebase's are its conflict pass, any other's are fix passes), its known cost and
 * its runs of unknown cost, and, when the earlier rebases could be read (`before`, rebaseTally; null unread), which
 * rebase of the Objective it is and what all of them cost.
 */
export function rebaseLine({ usd, conflict, restack = false, passes = 0, usdUnknown = 0, usdByBilling = null }, before = null) {
  const moved = !passes ? "clean, no model run" : conflict ? "a conflict pass" : `clean, ${passes} fix pass(es)`;
  // Built ahead: the move of its own commits onto the default branch, once its blocker closed.
  const how = restack ? `onto the default branch after its blocker closed, ${moved}` : moved;
  const own = usdUnknown > 0 ? usdUnknown : usd === null ? 1 : 0;
  const cost = rebaseUsd(usd, own, usdByBilling);
  if (!before) return `rebase (${how}): ${cost}`;
  return `rebase ${before.count + 1} of this Objective (${how}): ${cost}; all its rebases: ${spendText({ usd: before.usd + (usd ?? 0), unknown: before.unknown + own, byBilling: addBilling(before.byBilling, usdByBilling) })}`;
}

/** The rebase line in one comment body: {usd, conflict, restack? (true only), usdUnknown?, usdUnknownWhy?}, or null when it has none (or a broken one). */
export function rebaseCostOf(body) {
  const m = /^<!-- pendulum:rebase-cost (\{[^\n]*\}) -->$/m.exec(body || "");
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    const usd = typeof v.usd === "number" && Number.isFinite(v.usd) && v.usd >= 0 ? v.usd : null;
    return { usd, conflict: v.conflict === true, ...(v.restack === true ? { restack: true } : {}), ...unknownRead(v), ...billingParts(v) };
  } catch {
    return null;
  }
}

/**
 * Issue `issue`'s send-back rebases so far, from the rebase lines in the work stages' progress comments `comments`
 * written by `mine` (Pendulum's own login, or in local mode the login it posts as): `{count, usd, unknown, conflicts,
 * byBilling?}` (`byBilling`: the known dollars by billing, usage.mjs BILLING, when the lines name it).
 * `usd` is the known dollars with each stage's sandbox dollars, read from the vendor comment keyed as its progress
 * comment (vendorBody) when `comments` holds it; `unknown` counts the runs of unknown cost in them (a rebase with no
 * reported figure, its runs of unknown cost, a sandbox whose usage the vendor did not report).
 */
export function rebaseTally(comments, issue, mine = trustedAuthor) {
  const out = { count: 0, usd: 0, unknown: 0, conflicts: 0 };
  const keyOf = (body, kind) => new RegExp(`^<!-- pendulum:${issue}:${kind}:(work[A-Za-z0-9:-]{0,96}) -->`).exec(body || "")?.[1] ?? null;
  const vendor = new Map();
  for (const c of comments || []) {
    const key = mine(c) ? keyOf(c.body, "vendor") : null;
    const parts = key ? spendParts(c.body) : null;
    if (parts) vendor.set(key, parts);
  }
  const head = `<!-- pendulum:${issue}:progress:work`;
  for (const c of stageSections(comments, issue)) {
    if (!mine(c) || !(c.body || "").startsWith(head)) continue;
    const r = rebaseCostOf(c.body);
    if (!r) continue;
    out.count += 1;
    if (r.conflict) out.conflicts += 1;
    out.unknown += r.usdUnknown ?? (r.usd === null ? 1 : 0);
    const sandbox = vendor.get(keyOf(c.body, "progress"));
    if (sandbox && (sandbox.vendorUsd === null || sandbox.usdUnknownWhy?.includes("sandbox"))) out.unknown += 1;
    const sum = (r.usd ?? 0) + (sandbox?.vendorUsd ?? 0);
    out.usd = Math.round((out.usd + sum) * 1e4) / 1e4;
    const billed = addBilling(out.byBilling, r.usdByBilling);
    if (Object.keys(billed).length) out.byBilling = billed;
  }
  return out;
}
/**
 * The models a stage's harness line publishes (harnessMarker: its own model and the Objective's worker, sub-agent and
 * reviewer models, as choice.mjs ranWith gives them and the usage record's `ran` keeps them, and a reviewer rerun's
 * (`reviewers`), and the models its decision calls ran on (`decision`, #1293)); [] when it names none
 * (Copilot at its default, its event stream naming none: usage.mjs copilotRan), null when the record has no `ran` to say.
 */
export const publishedModels = (ran) => (ran && typeof ran === "object" ? [ran.worker, ran.subagent, ran.reviewer, ...(Array.isArray(ran.reviewers) ? ran.reviewers.map((r) => r?.model) : []), ...(Array.isArray(ran.decision) ? ran.decision : [])].filter((m, i, all) => typeof m === "string" && m && all.indexOf(m) === i) : null);
/** The routes a stage records it ran on (backend.mjs stageRoute), on its usage record and spend line (#570). */
export const ROUTES = Object.freeze(["actions", "local", "sandbox"]);
/** A route a stage records (ROUTES), or null. */
const routeCode = (v) => (ROUTES.includes(v) ? v : null);
/** A stage's exit as its usage record names it (`delivered`, `blocked`, `question`, ...): a code, never words; null for none. */
const exitCode = (v) => (typeof v === "string" && /^[a-z][a-z-]{0,30}$/.test(v) ? v : null);
/** A review stage's review passes when it ran more than one (#1527, review.mjs reviewHere), else null: one is the rule. */
export const reviewPassesRead = (v) => (Number.isInteger(v) && v > 1 ? v : null);
/**
 * The spend line a stage writes at its end, from its usage record (session.mjs writeUsage): `{usd, parts}` for
 * progress.spend. Every stage gets one: `usd` its known dollars (0 when no harness pass ran, or none reported), and its
 * runs of unknown cost (`usdUnknown`, `usdUnknownWhy`: usage.mjs UNKNOWN_WHY), never a figure for them.
 * `workerKeyUsd`: the relayed key's share, already in `usd`. `usdByBilling`: the known dollars by what they are (usage.mjs
 * BILLING), and `billing`, the kind its harness passes share, so the daily sum and the scorecard say how they are billed.
 * `usdByPass`: its known dollars by pass kind (usage.mjs usdByPass), which the finish card breaks the stage down by;
 * `rerun` (usage.mjs rerunRead) and `judgeOnly`: what the stage records it ran again, the card's churn. `noPass`: it ran
 * no pass of a kind (writeUsage's), so no round. `reviewPasses`: a review stage's review passes when more than one ran in
 * it (#1527), each a review round. `limitPaused`: the stage ended paused on its harness's
 * usage limit (local mode), or waiting to go on on another account (GitHub Actions and the cloud sandbox, #268), which
 * the scorecard counts per account (#266) and the finish card shows as time on hold (#614). `outagePaused`: the stage
 * ended paused on an outage (local mode, session.mjs outageExit), and `memoryPaused` as its loop paused it for the
 * machine's memory (stop.mjs stagePause), which the finish card shows the same way. `exit`: how the stage ended (its record's exit code), which the report's
 * Blocked stages read. `route`: the route it ran on (its record's: `actions`, `local`, `sandbox`), which the report's
 * route breakdown reads. `time`: the stage's wall time in parts (#686, stage-time.mjs stageTime), from its record's, which
 * the finish card's Run details and the report's `stageTimes` read. `ledger`: the per-pass ledger line written beside it (ledgerMarker), from the record's `ledger`;
 * absent for a record with none. A record of a pass through a bring-your-own-key provider (`byok`) writes no model in it.
 */
export function stageSpendLine(usage) {
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const byPass = passRead(usage?.usdByPass);
  const rerun = rerunRead(usage?.rerun);
  return { usd: num(usage?.usd) ?? 0, ...(Array.isArray(usage?.ledger) ? { ledger: ledgerMarker(usage.ledger, { model: usage.model, version: usage.ran?.pendulum, published: usage.byok === true ? null : publishedModels(usage.ran) }) } : {}), parts: { ...(num(usage?.workerKeyUsd) > 0 ? { workerKeyUsd: usage.workerKeyUsd } : {}), ...billingParts(usage), ...unknownParts(usage), ...(Object.keys(byPass).length ? { usdByPass: byPass } : {}), ...(rerun ? { rerun } : {}), ...(usage?.judgeOnly === true ? { judgeOnly: true } : {}), ...(usage?.noPass === true ? { noPass: true } : {}), ...(reviewPassesRead(usage?.reviewPasses) ? { reviewPasses: usage.reviewPasses } : {}), ...((usage?.exit === "paused" || usage?.exit === "waiting") && usage.usageLimit ? { limitPaused: true } : {}), ...(usage?.exit === "paused" && usage.outage && typeof usage.outage === "object" && !Array.isArray(usage.outage) ? { outagePaused: true } : {}), ...(usage?.exit === "paused" && usage.memory ? { memoryPaused: true } : {}), ...(exitCode(usage?.exit) ? { exit: usage.exit } : {}), ...(routeCode(usage?.route) ? { route: usage.route } : {}), ...(timeRead(usage?.time) ? { time: timeRead(usage.time) } : {}) } };
}
/**
 * The harness a stage runs, written into its progress comment from the stage's start: structured, so the bench scorer
 * (the 1.0 streak counts per harness) reads it whatever the stage's model or exit, never from the prose phase lines.
 */
/**
 * The progress comment's harness line: the stage's harness and its own model (the worker's, or the reviewer's), and with
 * `ran` (choice.mjs ranWith) the Objective's three models (`models`, null for a harness default) and their reasoning
 * efforts (`efforts`, null for the harness's own; none when all three are; `rebase`, the rebase and conflict passes', only
 * where the repository's rebase_effort sets one apart from the worker's, choice.mjs rebaseEffortSet), the reviewer's harness
 * where it is not the work's (`reviewerHarness`, #1050), each model and effort the reviewer's calls ran when a rerun ran
 * another (`reviewers`, session.mjs writeUsage), the harness, model and
 * host labels that chose them (`labels`, none on the repository's defaults), when its host labels open any, those
 * hosts (`hosts`), and in local mode the account's name (`account`).
 */
export const harnessMarker = (harness, model = "", ran = null) =>
  `<!-- pendulum:harness ${JSON.stringify({ harness, ...(model ? { model } : {}), ...(ran ? { models: { worker: ran.worker ?? null, subagent: ran.subagent ?? null, reviewer: ran.reviewer ?? null }, ...(ran.effort || ran.subagentEffort || ran.reviewerEffort || ran.rebaseEffort ? { efforts: { worker: ran.effort || null, subagent: ran.subagentEffort || null, reviewer: ran.reviewerEffort || null, ...(ran.rebaseEffort ? { rebase: ran.rebaseEffort } : {}) } } : {}), ...(ran.reviewerHarness ? { reviewerHarness: ran.reviewerHarness } : {}), ...(Array.isArray(ran.reviewers) && ran.reviewers.length > 1 ? { reviewers: ran.reviewers } : {}), ...(Array.isArray(ran.decision) && ran.decision.length ? { decision: ran.decision } : {}), labels: ran.labels ?? [], ...(ran.hosts?.length ? { hosts: ran.hosts } : {}) } : {}), ...(ran?.account ? { account: ran.account } : {}) })} -->`;
const SPEND = /^<!-- pendulum:spend (\{[^\n]*\}) -->$/m;
/**
 * What a progress comment's spend line records, as sumSpend's `{usd, unknown, byBilling}`: its known dollars (the total,
 * model and sandbox vendor together), its runs of unknown cost and, when the line names them, its dollars by billing
 * (usage.mjs BILLING; a sandbox vendor's in none); `{usd: 0, unknown: 0}` with no line.
 */
export function spendOf(body) {
  const p = spendParts(body);
  return { usd: Number.isFinite(p?.usd) && p.usd > 0 ? p.usd : 0, unknown: p?.usdUnknown ?? 0, ...(p?.usdByBilling ? { byBilling: p.usdByBilling } : {}) };
}
/**
 * The spend line's parts: `usd` (the known total the daily sum counts), for a sandbox stage `modelUsd` (the harness's)
 * and `vendorUsd` (the sandbox's, booked by the launcher at the stage's end; null when the vendor reported none), and
 * the runs of unknown cost in it (`usdUnknown`, `usdUnknownWhy`; absent for none) and its known dollars by billing
 * (`usdByBilling`, usage.mjs BILLING; absent when the line names none) and by pass kind (`usdByPass`, usage.mjs passRead;
 * absent when it names none), and what the stage ran again (`rerun`, usage.mjs rerunRead; `judgeOnly`, a review stage
 * started only to judge answers already made). `running`: the line was written while its stage ran (not its final
 * figure), with `usdRunning` of its unknown runs still open then (in flight, not unreported). Both are as of that write,
 * never "running now": a stage killed after it (SIGKILL, a machine restart) leaves the line as it was. `noPass`: the stage ran no pass of
 * a kind (usage.mjs PASS_KINDS): no work, review, answer, fix or conflict pass, so it is no round of any. `reviewPasses`:
 * a review stage's review passes when more than one ran in it (#1527), each a review round. `limitPaused`,
 * `outagePaused`, `memoryPaused`: the stage ended paused on a usage limit, on an outage, or for memory (stageSpendLine). `exit`: how
 * the stage ended (`blocked`, ...), a code, and `route`, the route it ran on (`actions`, `local`, `sandbox`; a vendor
 * comment's is `sandbox`), each absent on a line that records none. `time`: the stage's wall time in
 * parts (stage-time.mjs timeRead), absent on a line with none. Null when the body has no spend line.
 */
export function spendParts(body) {
  const m = SPEND.exec(body || "");
  if (!m) return null;
  try {
    const r = JSON.parse(m[1]);
    const n = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    const byPass = passRead(r?.usdByPass);
    const rerun = rerunRead(r?.rerun);
    const unknown = unknownRead(r);
    const open = unknown.usdUnknown && Number.isInteger(r?.usdRunning) && r.usdRunning > 0 ? Math.min(r.usdRunning, unknown.usdUnknown) : 0;
    return { usd: n(r?.usd) ?? 0, modelUsd: n(r?.modelUsd), vendorUsd: n(r?.vendorUsd), ...unknown, ...billingParts(r), ...(Object.keys(byPass).length ? { usdByPass: byPass } : {}), ...(rerun ? { rerun } : {}), ...(r?.judgeOnly === true ? { judgeOnly: true } : {}), ...(r?.running === true ? { running: true, ...(open ? { usdRunning: open } : {}) } : {}), ...(r?.noPass === true ? { noPass: true } : {}), ...(reviewPassesRead(r?.reviewPasses) ? { reviewPasses: r.reviewPasses } : {}), ...(r?.limitPaused === true ? { limitPaused: true } : {}), ...(r?.outagePaused === true ? { outagePaused: true } : {}), ...(r?.memoryPaused === true ? { memoryPaused: true } : {}), ...(exitCode(r?.exit) ? { exit: r.exit } : {}), ...(routeCode(r?.route) ? { route: r.route } : {}), ...(timeRead(r?.time) ? { time: timeRead(r.time) } : {}) };
  } catch {
    return null;
  }
}

/**
 * How a review finding ended (#546), from exact fields only, never from prose: `fixed-test` (a test the answer named
 * fails without the fix and passes with it), `fixed-verdict` (the reviewer's re-check's `fixed`), `answered` (its
 * `answered`: resolved without a change, by an acceptance entry, a rule or a maintainer's decision), `deferred` (its
 * `deferred`, to plan items open for later parts of a split Objective, #1092), `returned` (the project still needs
 * work outside this Objective, #1964), `not-fixed` (the
 * named test failed on the head, or the re-check's `unresolved`), `not-checkable` (no verdict: the re-check errored or
 * its answer could not be read, the answer held) and `open` (no answer of Pendulum's, or its resolution could not be
 * posted).
 */
export const FINDING_OUTCOMES = Object.freeze(["fixed-test", "fixed-verdict", "answered", "deferred", "returned", "not-fixed", "not-checkable", "open"]);
/**
 * The largest findings line a progress comment carries (findingsMarker), in characters: the findings that fit are
 * named in order, the rest counted (`more`), never named.
 */
export const FINDINGS_MAX = 8_000;
const FINDING_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;
const findingId = (id) => (Number.isSafeInteger(id) && id > 0) || isBodyFindingId(id);
const reviewId = (n) => Number.isSafeInteger(n) && n > 0;
/** One finding of a record as kept: {id, outcome, review?, from?, listed?}; null when it is not one. */
const findingItem = (x) => {
  if (!x || typeof x !== "object" || !findingId(x.id) || !FINDING_OUTCOMES.includes(x.outcome)) return null;
  return { id: x.id, outcome: x.outcome, ...(reviewId(x.review) ? { review: x.review } : {}), ...(typeof x.from === "string" && FINDING_LOGIN.test(x.from) ? { from: x.from } : {}), ...(x.listed === true && x.outcome === "open" ? { listed: true } : {}) };
};
/**
 * A review stage's findings record (#546), `update` merged in: `pr`; `reviews`, the ids of the reviews its own reviewer
 * posted; `items`, each finding it handled, {id, outcome (FINDING_OUTCOMES), review (the review that raised it, for
 * Pendulum's reviewer's), from (the login of a reviewer outside Pendulum), listed (true: `open` only because the stage
 * listed it, no check of its own judged it)}, by id. A later outcome replaces an earlier one; with `listed`, the update
 * only adds findings the record does not name yet (the stage's list of open findings, before any check of its own),
 * each marked `listed`.
 */
export function mergeFindings(rec, { pr = null, reviews = [], items = [], listed = false } = {}) {
  const byId = new Map((rec?.items || []).map((x) => [String(x.id), x]));
  for (const raw of items || []) {
    const x = findingItem(listed && raw?.outcome === "open" ? { ...raw, listed: true } : raw);
    if (!x) continue;
    const had = byId.get(String(x.id));
    if (had && listed) continue;
    // A check's outcome is no longer only listed.
    const kept = { ...had };
    delete kept.listed;
    byId.set(String(x.id), { ...kept, ...x });
  }
  return { pr: Number.isSafeInteger(pr) && pr > 0 ? pr : (rec?.pr ?? null), reviews: [...new Set([...(rec?.reviews || []), ...(reviews || []).filter(reviewId)])], items: [...byId.values()] };
}
/**
 * The progress comment's findings line (mergeFindings' record), within FINDINGS_MAX characters: the findings that fit,
 * in order, and the rest counted as `more`.
 */
export const findingsMarker = (rec) => {
  const items = rec?.items || [];
  const line = (n) => {
    const json = JSON.stringify({ ...(rec?.pr ? { pr: rec.pr } : {}), reviews: rec?.reviews || [], items: items.slice(0, n), ...(items.length > n ? { more: items.length - n } : {}) });
    return `<!-- pendulum:findings ${json.replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
  };
  let n = items.length;
  let text = line(n);
  while (text.length > FINDINGS_MAX && n > 0) text = line((n -= 1));
  return text;
};
const FINDINGS = /^<!-- pendulum:findings (\{[^\n]*\}) -->$/gm;
/**
 * A progress comment's findings record (findingsMarker), its last line: {pr, reviews, items, more}, each field checked as
 * mergeFindings keeps it; null when it has none. The caller decides whose comment it trusts.
 */
export function findingsOf(body) {
  const line = [...String(body || "").matchAll(FINDINGS)].at(-1);
  if (!line) return null;
  try {
    const v = JSON.parse(line[1]);
    if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.items)) return null;
    const rec = mergeFindings(null, { pr: v.pr, reviews: Array.isArray(v.reviews) ? v.reviews : [], items: v.items });
    return { ...rec, more: Number.isSafeInteger(v.more) && v.more > 0 ? v.more : 0 };
  } catch {
    return null;
  }
}

/**
 * The largest per-pass ledger line a progress comment carries (ledgerMarker), in characters. A stage whose ledger does
 * not fit gets a line saying so and a marker with its pass count alone (`cut`): its usage record stays the ledger's source.
 */
// One semver pre-release identifier: 0, a number with no leading zero, or a word (bounded, so a number stays exact).
const PRE_ID = String.raw`(?:0|[1-9]\d{0,8}|\d{0,9}[A-Za-z-][0-9A-Za-z-]{0,30})`;
const PRE = String.raw`(?:-${PRE_ID}(?:\.${PRE_ID}){0,5})?`;
// The build part: dot-separated identifiers, 40 characters in all (release.mjs pendulumBuild writes it from a ref).
const BUILD = String.raw`(?:\+(?=[0-9A-Za-z.-]{1,40}$)[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
const CORE = String.raw`(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})`;
/** A Pendulum version as its records carry it: semver major.minor.patch, an optional pre-release and build (1.0.0-rc.1+0a1b2c3d4e5f). */
export const VERSION_SHAPE = new RegExp(`^${CORE}${PRE}${BUILD}$`);
/** A release tag of Pendulum's: `v` and a version with no build part (v0.10.123, v1.0.0-rc.1). */
export const RELEASE_TAG = new RegExp(`^v${CORE}${PRE}$`);
/** A release tag's version for order: [major, minor, patch] as numbers, and its pre-release identifiers (semver). */
const versionOf = (v) => {
  const [core, pre] = String(v).replace(/^v/, "").split("+")[0].split(/-(.*)/s);
  return { nums: core.split(".").map(Number), pre: pre ? pre.split(".") : [] };
};
/** Semver order of two pre-release identifiers: numbers by value and below words, words by ASCII. */
const preOrder = (a, b) => {
  // A numeric identifier is one that round-trips through Number: VERSION_SHAPE allows no leading zero.
  const num = (x) => Number.isSafeInteger(Number(x)) && Number(x) >= 0 && String(Number(x)) === x;
  const [na, nb] = [num(a), num(b)];
  if (na && nb) return Number(a) - Number(b);
  if (na !== nb) return na ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};
/** Whether release `a` is older than release `b` (X.Y.Z or X.Y.Z-pre, with or without the v), by semver precedence. */
export const olderRelease = (a, b) => {
  const [x, y] = [versionOf(a), versionOf(b)];
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i];
  // The same X.Y.Z: a pre-release comes before the release, then identifier by identifier, fewer first.
  if (!x.pre.length || !y.pre.length) return x.pre.length > 0 && y.pre.length === 0;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i += 1) {
    const o = preOrder(x.pre[i], y.pre[i]);
    if (o) return o < 0;
  }
  return x.pre.length < y.pre.length;
};

export const LEDGER_MAX = 6_000;
const LEDGER = /^<!-- pendulum:ledger (\{[^\n]*\}) -->$/m;
const LEDGER_LABEL = /^[a-z][a-z0-9-]{0,60}$/;
const LEDGER_MODEL = /^[A-Za-z0-9._:/-]{1,80}$/;
const LEDGER_EFFORT = /^[a-z]{1,16}$/;
const ledgerUsd = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e6) / 1e6 : null);
const ledgerCount = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const ledgerWord = (re, v) => (typeof v === "string" && re.test(v) ? v : null);
const ledgerBilling = (v) => (BILLING.includes(v) ? v : null);
const ledgerMs = (at) => (typeof at === "string" && Number.isFinite(Date.parse(at)) ? Date.parse(at) : null);
/** A pass time read from the line (`ms`, in Unix milliseconds), as ISO. */
const ledgerIso = (n) => (ledgerCount(n) === null || n > 8.64e15 ? null : new Date(n).toISOString());
/** A pass's dollars by billing when nothing splits them (usage.mjs usdByBilling for one pass with no relayed key): its own kind's. */
const plainByBilling = (billing, usd) => (billing ? { [billing]: usd ?? 0 } : {});
const sameByBilling = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

/**
 * The per-pass ledger line a stage writes with its spend line on every route (#543), from its usage record's `ledger`
 * (usage.mjs passLedger), the stage's `model` and the Pendulum `version` that ran it: numbers and labels only, short keys.
 * Top level: `v` (the release), `m` (the stage's model) and `b` (the first pass's billing), each left out when none; `p`,
 * one entry per pass: `l` its label, `d` its calls for a decision record, `m` and `b` where they differ from the top's,
 * `e` its effort, `ms` [start, end] in Unix milliseconds, `u` its known dollars (to a millionth, as the spend line), `q` and `w`
 * its runs of unknown cost and their codes (usage.mjs UNKNOWN_WHY), `y` its dollars by billing where they are not all at
 * its own kind, `k` a relayed key's share, `n` its tokens [input, output, cached, written], `r` 1 when it resumed a
 * session and `c` its first request's cache [read, written]. A string that is no label of its kind is left out. A line
 * over LEDGER_MAX characters is not written: a line in the comment says so, and the marker carries the pass count alone
 * (ledgerCut).
 * A model is written only when the stage's harness line already publishes it (`published`: the models it names, harnessMarker),
 * so a resolved id the harness reports (a Bedrock inference profile ARN names an AWS account) never reaches the comment;
 * a pass on another model reads as none (`m` null). A harness line that names no model at all (`published` empty: Copilot
 * at its default, its model from GitHub's own catalog) lets the stage's `model` through, which the finish card names it
 * by. With `published` null (not known) no model is written.
 */
export function ledgerMarker(ledger, { model = null, version = null, published = null } = {}) {
  const passes = (Array.isArray(ledger) ? ledger : []).filter((e) => e && typeof e === "object");
  const shown = (x) => (Array.isArray(published) && published.includes(x) ? x : null);
  const stageModel = Array.isArray(published) && !published.length ? ledgerWord(LEDGER_MODEL, model) : shown(ledgerWord(LEDGER_MODEL, model));
  const top = { ...(ledgerWord(VERSION_SHAPE, version) ? { v: version } : {}), ...(stageModel ? { m: stageModel } : {}) };
  const firstBilling = ledgerBilling(passes[0]?.billing);
  if (firstBilling) top.b = firstBilling;
  const p = passes.map((e) => {
    const out = {};
    const label = ledgerWord(LEDGER_LABEL, e.label);
    if (label) out.l = label;
    if (e.decision === true) out.d = ledgerCount(e.calls) || 1;
    const own = ledgerWord(LEDGER_MODEL, e.model);
    const m = own !== null && own === (top.m ?? null) ? own : shown(own);
    if (m !== (top.m ?? null)) out.m = m;
    const b = ledgerBilling(e.billing);
    if (b !== (top.b ?? null)) out.b = b;
    const effort = ledgerWord(LEDGER_EFFORT, e.effort);
    if (effort) out.e = effort;
    const t = [ledgerMs(e.started), ledgerMs(e.ended)];
    if (t.some((x) => x !== null)) out.ms = t;
    const u = ledgerUsd(e.usd);
    if (u !== null) out.u = u;
    const q = ledgerCount(e.usdUnknown);
    if (q) out.q = q;
    const w = [...new Set((Array.isArray(e.usdUnknownWhy) ? e.usdUnknownWhy : []).filter((x) => typeof x === "string" && Object.hasOwn(UNKNOWN_WHY, x)))];
    if (w.length) out.w = w;
    const y = Object.fromEntries(Object.entries(billingRead(e.usdByBilling)).map(([kind, v]) => [kind, ledgerUsd(v)]));
    if (!sameByBilling(y, plainByBilling(b, u))) out.y = y;
    const k = ledgerUsd(e.workerKeyUsd);
    if (k !== null) out.k = k;
    const tk = e.tokens && typeof e.tokens === "object" ? e.tokens : {};
    const n = [ledgerCount(tk.input), ledgerCount(tk.output), ledgerCount(tk.cached), ledgerCount(tk.written)];
    if (n.some((x) => x !== null)) out.n = n;
    if (e.resumed === true) out.r = 1;
    const fc = e.firstCache;
    if (fc && typeof fc === "object") out.c = [ledgerCount(fc.cached), ledgerCount(fc.written)];
    return out;
  });
  const line = `<!-- pendulum:ledger ${JSON.stringify({ ...top, p })} -->`;
  return line.length <= LEDGER_MAX ? line : ledgerCut(p.length, `over the ${LEDGER_MAX}-character bound of its line`);
}

/**
 * The ledger line's cut form: a line a person reads saying why the ledger is not in the comment, and the marker with
 * the pass count alone (`{"cut": N}`). `passes`: a count, or a written ledger line (ledgerMarker) to count them from.
 */
export function ledgerCut(passes, why) {
  const n = typeof passes === "string" ? (ledgerOfComment(passes)?.ledger?.length ?? ledgerOfComment(passes)?.cut ?? 0) : ledgerCount(passes) ?? 0;
  return `Per-pass ledger: ${n} passes, ${why}; the stage's usage record holds it.\n<!-- pendulum:ledger ${JSON.stringify({ cut: n })} -->`;
}

/**
 * The per-pass ledger line in a progress comment's body (ledgerMarker), read back: `{ledger, model, version}`, each
 * entry in usage.mjs passLedger's shape (its `firstCache` as `{cached, written}`, its times to the millisecond from `ms`); `{cut}` (the
 * pass count) when the ledger did not fit; null with no line or a broken one. Only labels and numbers are taken, each
 * checked as its kind; anything else reads as none. The caller decides whose comment it trusts (finish-card.mjs
 * pendulumOwn, report.mjs ownPredicate): this reads a body alone.
 */
export function ledgerOfComment(body) {
  const m = LEDGER.exec(body || "");
  if (!m) return null;
  let v;
  try {
    v = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (!Object.hasOwn(v, "p") && ledgerCount(v.cut) !== null) return { cut: v.cut };
  if (!Array.isArray(v.p) || v.p.some((e) => !e || typeof e !== "object" || Array.isArray(e))) return null;
  const model = ledgerWord(LEDGER_MODEL, v.m);
  const billing = ledgerBilling(v.b);
  const ledger = v.p.map((e) => {
    const b = Object.hasOwn(e, "b") ? ledgerBilling(e.b) : billing;
    const usd = ledgerUsd(e.u);
    // Its times: `ms`, in Unix milliseconds.
    const t = Array.isArray(e.ms) ? e.ms : [];
    const n = Array.isArray(e.n) ? e.n : [];
    const c = Array.isArray(e.c) ? e.c : null;
    const y = e.y && typeof e.y === "object" && !Array.isArray(e.y) ? Object.fromEntries(Object.entries(billingRead(e.y)).map(([kind, x]) => [kind, ledgerUsd(x)])) : null;
    return {
      label: ledgerWord(LEDGER_LABEL, e.l),
      ...(Object.hasOwn(e, "d") ? { decision: true, calls: ledgerCount(e.d) || 1 } : {}),
      model: Object.hasOwn(e, "m") ? ledgerWord(LEDGER_MODEL, e.m) : model,
      effort: ledgerWord(LEDGER_EFFORT, e.e),
      started: ledgerIso(t[0]),
      ended: ledgerIso(t[1]),
      usd,
      usdUnknown: ledgerCount(e.q) ?? 0,
      usdUnknownWhy: [...new Set((Array.isArray(e.w) ? e.w : []).filter((x) => typeof x === "string" && Object.hasOwn(UNKNOWN_WHY, x)))],
      billing: b,
      usdByBilling: y ?? plainByBilling(b, usd),
      workerKeyUsd: ledgerUsd(e.k),
      tokens: { input: ledgerCount(n[0]), output: ledgerCount(n[1]), cached: ledgerCount(n[2]), written: ledgerCount(n[3]) },
      resumed: e.r === 1,
      firstCache: c ? { cached: ledgerCount(c[0]), written: ledgerCount(c[1]) } : null,
    };
  });
  return { ledger, model, version: ledgerWord(VERSION_SHAPE, v.v) };
}

const money = (n) => (Number.isFinite(n) ? `$${n.toFixed(n < 1 ? 4 : 2)}` : "?");
const word = (s) => (typeof s === "string" && /^[A-Za-z0-9._:/-]{1,40}$/.test(s) ? s : "?");
/**
 * The vendor comment's line for a sandbox stage's end (vendorBody; codes, numbers and the vendor's dated rates only):
 * the sandbox's state, its active CPU and wall seconds, its size, the list rates and the stage's vendor dollars with the
 * stopped stretch's storage. `cost` is adapters/sandbox.mjs stageVendorCost's; `error` a code when the usage could not be read.
 */
export function vendorLine({ id, state, cost, rates, at = new Date().toISOString(), error = null }) {
  const clock = lineClock(Date.parse(at) || Date.now());
  const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "?");
  const size = Number.isFinite(cost.vcpus) || Number.isFinite(cost.memoryMb) ? `${cost.vcpus ?? "?"} vCPU / ${Number.isFinite(cost.memoryMb) ? Math.round(cost.memoryMb / 1024) : "?"} GB` : "size unknown";
  const r = rates || {};
  const rate = `${word(r.vendor)} ${word(r.plan)} list rates (${word(r.region)}, read ${word(r.date)}): ${money(r.activeCpuHour)}/CPU-hour, ${money(r.memoryGbHour)}/GB-hour, ${money(r.snapshotGbMonth)}/GB-month stored`;
  const unreported = cost.usd === null || cost.usageUnknown;
  const use = unreported ? `usage not reported${error ? ` (${word(error)})` : ""}` : `${secs(cost.activeCpuMs)} active CPU in ${secs(cost.wallMs)}`;
  const stored = cost.storedMs > 0 ? `; stopped ${(cost.storedMs / 3_600_000).toFixed(1)} h before it with ${Number.isFinite(cost.storedBytes) ? `${(cost.storedBytes / 1e9).toFixed(2)} GB` : "? GB"} saved: ${money(cost.storedUsd)}` : "";
  const id_ = typeof id === "string" && /^pendulum-[A-Za-z0-9_-]{1,60}$/.test(id) ? id : "?";
  return `- ${clock} sandbox \`${id_}\` ${word(state)}: ${use}, ${size}; ${rate}; vendor ${cost.usd === null ? "unknown" : `${money(cost.usd)}${cost.usageUnknown ? " plus its unknown usage" : ""}`} this stage${stored}`;
}

/**
 * The vendor comment's body (`<!-- pendulum:<n>:vendor:<stage>:<key> -->`, one per stage, written by its one booker):
 * `line` (vendorLine) and a spend line of the vendor's dollars, which `daily_usd` adds to the stage's progress comment's
 * model dollars. `modelUsd`: the harness's known dollars from the usage record, for a stage that left no progress
 * comment, with `modelUnknown` (usage.mjs unknownOf: `{usdUnknown, usdUnknownWhy}`) its runs of unknown cost and
 * `modelBilling` its billing (the record's `{usdByBilling, billing}`, usage.mjs BILLING; the vendor's dollars are in
 * none). `card`: the comment's headline (card-kit.mjs vendorCard), above Run details holding `line`. A usage
 * the vendor did not report (`vendorUnknown`, or no figure at all: `vendorUsd: null`) is one run of unknown cost
 * (UNKNOWN_WHY `sandbox`) beside the vendor's known dollars, never $0 or a bound. Its spend line records its route,
 * `sandbox`.
 */
export function vendorBody({ line, vendorUsd, vendorUnknown = false, modelUsd = null, modelUnknown = null, modelBilling = null, card = null }) {
  const round = (n) => Math.round(n * 1e6) / 1e6;
  const vendor = Number.isFinite(vendorUsd) ? round(vendorUsd) : null;
  const model = Number.isFinite(modelUsd) ? round(modelUsd) : null;
  const unknown = unknownOf([...(modelUnknown?.usdUnknown ? [{ usd: 0, ...modelUnknown }] : []), ...(vendor === null || vendorUnknown ? [{ usd: null, usdUnknown: 1, usdUnknownWhy: ["sandbox"] }] : [])]);
  // With `card` (card-kit.mjs vendorCard's headline, #589): the headline first, the line in Run details, the spend line last.
  const said = `Pendulum's sandbox cost for this stage:\n${line}`;
  return `${card ? `${card}\n\n<details><summary>Run details</summary>\n\n${said}\n\n</details>` : said}\n${spendMarker(round((vendor ?? 0) + (model ?? 0)), { ...(model === null ? {} : { modelUsd: model }), vendorUsd: vendor, ...(model === null ? {} : billingParts(modelBilling)), ...unknown, route: "sandbox" })}`;
}

// ----------------------------------------------------------------- launch

/** The Objective an event's branch names (`pendulum/<n>`), or null. */
export const branchIssue = (ref) => {
  const m = /^pendulum\/(\d+)$/.exec(String(ref || ""));
  return m ? Number(m[1]) : null;
};
/** An ISO time from a payload or a record, normalised; null when it is not a time. */
const isoOrNull = (t) => (t && Number.isFinite(Date.parse(t)) ? new Date(Date.parse(t)).toISOString() : null);

/**
 * What a launcher was started for, from the event GitHub delivered (pure; the caller reads GITHUB_EVENT_NAME and the
 * payload). `issue` is set when the dispatcher named the Objective (the launch job's matrix: a pick or a sweep's
 * re-launch): kind `swept`, whatever event ticked the dispatcher. Otherwise one of:
 *   comment  a new comment on an Objective issue (not a PR), not one of Pendulum's own marker comments
 *   checks   a finished check suite (an App's CI) or workflow run (CI on Actions) on a pendulum/<n> branch
 *   review   the review label on a pendulum/<n> PR, or the PR marked ready
 * Returns {kind, issue, at, sha?, pr?, author?, human?} with `at` the event's own time where the payload has one
 * (null where it has none: the caller uses the workflow run's creation time), or {skip: reason}.
 */
export function launchEvent(name, payload = {}, { issue = null, repoFull = "" } = {}) {
  if (issue) return { kind: "swept", issue: Number(issue), at: null };
  const own = (full) => !repoFull || sameRepo(full, repoFull);
  if (name === "issue_comment") {
    if (payload.action !== "created") return { skip: `issue_comment ${payload.action}` };
    if (payload.issue?.pull_request) return { skip: "a comment on a pull request" };
    const c = payload.comment || {};
    // A local loop posts its progress and markers with a person's token: they are Pendulum's records, not an answer.
    if (String(c.body || "").startsWith("<!-- pendulum:")) return { skip: "one of Pendulum's own marker comments" };
    return { kind: "comment", issue: payload.issue?.number ?? null, at: isoOrNull(c.created_at), author: { user: c.user ?? null, author_association: c.author_association ?? null }, human: c.user?.type !== "Bot" };
  }
  if (name === "check_suite" || name === "workflow_run") {
    const s = name === "check_suite" ? payload.check_suite : payload.workflow_run;
    if (payload.action !== "completed" || !s) return { skip: `${name} ${payload.action}` };
    const n = branchIssue(s.head_branch);
    if (!n) return { skip: `${name} on a branch that is not pendulum/<issue>` };
    // A fork's run can carry a pendulum/<n> branch name too; only this repository's own branch is an Objective's. A
    // check suite names no repository: the caller compares its head with the branch's (launchDecision headSha).
    if (name === "workflow_run" && !own(s.head_repository?.full_name)) return { skip: "a workflow run from another repository" };
    return { kind: "checks", issue: n, at: isoOrNull(s.updated_at), sha: s.head_sha ?? null };
  }
  if (name === "pull_request") {
    const pr = payload.pull_request || {};
    const n = branchIssue(pr.head?.ref);
    if (!n) return { skip: "not a pendulum/<issue> branch" };
    if (!own(pr.head?.repo?.full_name)) return { skip: "a PR from another repository" };
    const labelled = payload.action === "labeled" && payload.label?.name === REVIEW_LABEL;
    if (!labelled && payload.action !== "ready_for_review") return { skip: `pull_request ${payload.action}` };
    return { kind: "review", issue: n, pr: pr.number ?? null, at: isoOrNull(pr.updated_at), sha: pr.head?.sha ?? null, ready: payload.action === "ready_for_review", human: payload.sender?.type !== "Bot", draft: !!pr.draft };
  }
  if (name === "repository_dispatch") {
    // A stage in a sandbox asks the launcher for fresh tokens, for a cross-OS CI run (cross-os.mjs launcherRelay), for a
    // dispatcher tick (base-wait.mjs baseCheckTick) or for its next step (stage.mjs): only Pendulum sends these.
    const p = payload.client_payload || {};
    if (payload.action !== "pendulum-stage") return { skip: `repository_dispatch ${payload.action}` };
    if (!Number.isSafeInteger(p.issue) || p.issue < 1 || typeof p.claim !== "string" || !["token", "cross-os", "tick", "ended"].includes(p.want)) return { skip: "a stage event without its issue, claim or want" };
    // `ask`: when a request was made, naming that one request; absent on an end.
    const ask = p.want !== "ended" && Number.isSafeInteger(p.ask) && p.ask > 0 ? p.ask : null;
    if (p.want !== "cross-os") return { kind: "stage", issue: p.issue, claim: p.claim, want: p.want, ask, sender: payload.sender ?? null, at: null };
    // A cross-OS run: the head it is for, and the workflow and ref the stage named, which the launcher checks against its
    // own setting and the stage's branch (cross-os.mjs launcherDispatch).
    if (!ask || !/^[0-9a-f]{40}$/.test(String(p.sha))) return { skip: "a cross-OS request without its ask or head" };
    const plain = (v, n) => (typeof v === "string" && v.length <= n ? v : "");
    return { kind: "stage", issue: p.issue, claim: p.claim, want: p.want, ask, sha: p.sha, workflow: plain(p.workflow, 200), ref: plain(p.ref, 255), sender: payload.sender ?? null, at: null };
  }
  return { skip: `${name} names no Objective` };
}

/**
 * The sandbox marker comment's JSON line; its first line is marker(issue, "sandbox"). `<` and `>` are escaped inside
 * the JSON (\u003c, \u003e), so no value can close the HTML comment or open markup.
 */
export const sandboxMarkerLine = (rec) => `<!-- pendulum:sandbox ${JSON.stringify(rec).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")} -->`;
const SANDBOX = /^<!-- pendulum:sandbox (\{[^\n]*\}) -->$/m;
/** The record in a sandbox marker comment body, or null. */
export function sandboxRecordOf(body) {
  const m = SANDBOX.exec(body || "");
  if (!m) return null;
  try {
    const r = JSON.parse(m[1]);
    return r && typeof r === "object" && !Array.isArray(r) ? r : null;
  } catch {
    return null;
  }
}
/** The stage's own part of the sandbox record: one comment per stage claim, written by that stage alone (stage.mjs). */
export const stageMarker = (issue, claim) => marker(issue, "stage", claim);
const ownOldest = (comments, head, self) => (comments || []).filter((x) => self(x) && (x.body || "").startsWith(`${head}\n`)).sort((a, b) => a.id - b.id)[0];
/**
 * The stage's own comment for `claim` among `comments`, or undefined: the one written last (its record's `at`, then
 * its id), should a list that lagged the stage's first write ever have left two.
 */
export function stagePartComment(comments, issue, claim, { self = ownRecord } = {}) {
  const head = `${stageMarker(issue, claim)}\n`;
  const at = (c) => Date.parse(sandboxRecordOf(c.body)?.at) || 0;
  return (comments || []).filter((x) => self(x) && (x.body || "").startsWith(head)).sort((a, b) => at(b) - at(a) || b.id - a.id)[0];
}

/**
 * The Objective's sandbox record, merged from its single-writer parts (docs/ADAPTERS.md, Records): the claim comment
 * `<!-- pendulum:<n>:sandbox -->` (launchers and the sweep, under the Objective's record lock) and, while it says
 * `running`, the comment of the stage holding its claim (`<!-- pendulum:<n>:stage:<claim> -->`, that stage alone): its
 * fields over the claim comment's, its launch entry added where the launcher's is missing, a quota streak over (a
 * stage that writes has started). Pendulum's own comments only (anyone can paste a marker into theirs), the oldest when
 * there are two. Carries the claim comment's id and updated_at.
 */
export function sandboxRecord(comments, issue, { self = ownRecord } = {}) {
  const c = ownOldest(comments, marker(issue, "sandbox"), self);
  if (!c) return null;
  const base = { ...sandboxRecordOf(c.body), commentId: c.id, updatedAt: c.updated_at ?? null };
  const part = base.state === "running" && typeof base.claim === "string" ? sandboxRecordOf(stagePartComment(comments, issue, base.claim, { self })?.body) : null;
  if (!part) return base;
  const { launch, claim, quota, ...fields } = part;
  const { quota: _, ...kept } = base;
  return { ...kept, ...fields, launches: launch && typeof launch === "object" ? withLaunch(base.launches, launch) : base.launches };
}

/** How many launches a sandbox record keeps, the latest last. */
export const KEEP_LAUNCHES = 10;
/**
 * `launches` with a started stage's entry in it. A start is one entry per cue and launch run, which both parts of the
 * record carry: the launcher's after the start, and the stage's from its first beat (which can come first). `replace`: the launcher's own entry, with its timings, takes the place
 * of the stage's; without it an entry already there is kept.
 */
const sameStart = (entry) => (l) => l?.ok === true && l.cue === entry.cue && l.run === entry.run;
export function withLaunch(launches, entry, { replace = false } = {}) {
  const list = Array.isArray(launches) ? launches : [];
  const same = sameStart(entry);
  if (!replace && list.some(same)) return list;
  return [...list.filter((l) => !same(l)), entry].slice(-KEEP_LAUNCHES);
}

/** The tags an Objective's sandbox carries: the vendor-side half of finding it (docs/ADAPTERS.md). */
export const sandboxTags = (repoId, issue) => ({ pendulum: "objective", "pendulum-repo": String(repoId), "pendulum-issue": String(issue) });
/** A sandbox id Pendulum made and may adopt: its own prefix and plain characters (the vendor's names, sandbox-vercel.mjs). */
export const pendulumSandboxId = (id) => typeof id === "string" && /^pendulum-[A-Za-z0-9_-]{1,60}$/.test(id);

/**
 * The sandbox to use: the one the record names, when the vendor still lists it with this Objective's tags in a usable
 * state (stopped or running). Anything else, an unrecorded sandbox with matching tags included, is not adopted: the
 * launcher creates a new one. Reason: only Pendulum's own record says which sandbox holds the Objective's work.
 */
export function pickSandbox(listed, { repoId, issue, recordedId = null }) {
  if (!pendulumSandboxId(recordedId)) return null;
  const want = sandboxTags(repoId, issue);
  const s = (listed || []).find((x) => x.id === recordedId);
  if (!s || !["stopped", "running"].includes(s.state)) return null;
  return Object.entries(want).every(([k, v]) => s.tags?.[k] === v) ? s.id : null;
}

/**
 * When a PR's review was last asked for, from its issue timeline: the review label's last `labeled` event (counted only
 * while the PR carries the label, `labelled`) or a person's last `ready_for_review` (an App's is the worker's own
 * transition, never a cue), whichever is later. Every launcher (the Action, the sweep) reads the same
 * timeline, so one request is one cue (`since`) whichever event or process saw it. Times are ISO strings or null.
 */
export function reviewRequestOf(events, { labelled }) {
  let labelledAt = null;
  let readyAt = null;
  for (const e of events || []) {
    if (e?.event === "labeled" && e.label?.name === REVIEW_LABEL && isoOrNull(e.created_at)) labelledAt = e.created_at;
    if (e?.event === "ready_for_review" && e.actor && e.actor.type !== "Bot" && isoOrNull(e.created_at)) readyAt = e.created_at;
  }
  const later = (a, b) => (!a ? b : !b ? a : Date.parse(a) >= Date.parse(b) ? a : b);
  return { labelledAt: labelled ? labelledAt : null, readyAt, since: labelled ? later(labelledAt, readyAt) : readyAt };
}

/** Whether the record shows a successful start of `stage` at or after `since` (an ISO time). */
export function launchedSince(record, stage, since) {
  const t = Date.parse(since);
  return (record?.launches || []).some((l) => l.ok === true && l.stage === stage && Number.isFinite(t) && Date.parse(l.at) >= t);
}

/**
 * Whether the record says a stage holds the sandbox now: running, within its lease (the launcher's claim, then the
 * stage's heartbeat, extend it ten minutes at a time). A record with no lease falls back to `staleMs` from its time.
 */
export const stageHolds = (record, now, staleMs) => record?.state === "running" && (record.leaseUntil ? now < Date.parse(record.leaseUntil) : now - Date.parse(record.at) < staleMs);

/** How long past its wall clock a stage may run before the stage's watchdog ends it (stage.mjs). */
export const STAGE_GRACE_MS = 3 * 60_000;
/** What a sandbox session keeps after a stage's wall clock: the watchdog's grace, then packing and announcing the end. */
export const SESSION_RESERVE_MS = STAGE_GRACE_MS + 3 * 60_000;

/**
 * The launcher's note for a stage whose wall clock one vendor session cut below timeout_minutes (launch.mjs
 * startInSandbox): the stage's environment carries it as PENDULUM_STAGE_SESSION_CAP, so a time cap there Blocks naming
 * the vendor's cap (sessionCapNote), not a bare "time cap reached". Empty when nothing was cut.
 */
export const sessionCapEnv = ({ vendor, setting, minutes }) => (Number(setting) > Number(minutes) && Number(minutes) > 0 && vendor ? { PENDULUM_STAGE_SESSION_CAP: JSON.stringify({ vendor: String(vendor), setting: Number(setting), minutes: Number(minutes) }) } : {});
/** What a time-cap Block adds when the vendor's session cut the stage (PENDULUM_STAGE_SESSION_CAP); "" otherwise. */
export function sessionCapNote(cap) {
  let c;
  try {
    c = JSON.parse(cap || "null");
  } catch {
    return "";
  }
  if (!c || typeof c.vendor !== "string" || !/^[a-z0-9-]{1,40}$/.test(c.vendor) || !(c.minutes > 0) || !(c.setting > c.minutes)) return "";
  return `the ${c.vendor} sandbox's session cap: one vendor session gave this stage ${c.minutes} of timeout_minutes ${c.setting} (docs/ADAPTERS.md, "Fresh session per stage")`;
}

/**
 * A started stage's end by its own clock: `minutes` from the start (`commandAt`), never past the session's end less
 * SESSION_RESERVE_MS. The launcher and the stage both write it (launch.mjs startInSandbox, stage.mjs startedFields), so
 * whichever writer lands last, the record has it. Null without a start time or a wall clock.
 */
export function stageDeadline(commandAt, minutes, sessionEnd) {
  const start = Date.parse(commandAt);
  if (!Number.isFinite(start) || !(Number(minutes) > 0)) return null;
  const end = Date.parse(sessionEnd);
  return new Date(Math.min(start + Number(minutes) * 60_000, Number.isFinite(end) ? end - SESSION_RESERVE_MS : Infinity)).toISOString();
}

/**
 * A stage's wall clock in whole minutes: its setting, cut so that it ends SESSION_RESERVE_MS before the sandbox's session
 * does (`sessionEnd`, the vendor's own time); 0 when the session leaves no room. An unknown end keeps the setting.
 */
export function stageMinutes({ sessionEnd, timeoutMinutes, now = Date.now() }) {
  const setting = Number(timeoutMinutes) > 0 ? Number(timeoutMinutes) : Infinity;
  const left = Date.parse(sessionEnd) - now - SESSION_RESERVE_MS;
  if (!Number.isFinite(left)) return Number.isFinite(setting) ? setting : 0;
  return Math.max(0, Math.min(setting, Math.floor(left / 60_000)));
}

/** When the stage's watchdog fires, in ms from `now`: its wall clock plus the grace, and never later than 3 minutes before the session ends. */
export function watchdogMs({ minutes, sessionEnd, now = Date.now() }) {
  const byClock = minutes * 60_000 + STAGE_GRACE_MS;
  const bySession = Date.parse(sessionEnd) - now - 3 * 60_000;
  return Math.max(0, Number.isFinite(bySession) ? Math.min(byClock, bySession) : byClock);
}

/** Failed starts in one Running stint (or one review request) before the Objective is Blocked instead of tried again. */
export const MAX_FAILED_STARTS = 3;
/**
 * Start failures that say nothing about the Objective: the vendor (or the launch job's clock) failed it. They are
 * retried with a growing pause and never Block; a vendor's outage holds new picks instead (transientHold).
 */
export const TRANSIENT_START = Object.freeze(["rate_limited", "unavailable", "timeout"]);
/** The launch job's own limit: workflow-template.yml's `launch` job's timeout-minutes (a test checks they agree). */
export const LAUNCH_JOB_MS = 5 * 60_000;
/** The name of a dispatcher run's launch job for Objective `n`: workflow-template.yml's `launch` matrix job. */
export const launchJobName = (n) => `launch (${n})`;
/**
 * What became of the launch a dispatcher run named for Objective `n`, from that run's jobs as GitHub lists them and,
 * when none of them is the launch job for `n`, the run itself (`run`, actions/runs/{run}): `{ended: iso}` once its
 * launch job for `n` has completed (the latest attempt), at that completion, or once the run has completed with no launch
 * job for `n` (the matrix never had it), at the run's end; else `{running: true, until}`, the job queued, waiting for a
 * runner or its concurrency group, or running, `until` the moment its own limit ends it when it has started
 * (LAUNCH_JOB_MS), null when it has not. GitHub lists a matrix job only once it expands the matrix, after the `dispatch`
 * job it needs completes: until the run has completed, no launch job listed is one still to come. With no launch job
 * listed and `run` not read, it says `unlisted: true` too: the run's own status decides.
 */
export function launchJobState(jobs, n, run = null) {
  const list = Array.isArray(jobs) ? jobs : [];
  const job = list.filter((j) => j?.name === launchJobName(n)).sort((a, b) => (b.run_attempt ?? 0) - (a.run_attempt ?? 0) || (b.id ?? 0) - (a.id ?? 0))[0];
  if (job) return job.status === "completed" ? { ended: job.completed_at ?? null } : { running: true, until: Number.isFinite(Date.parse(job.started_at)) ? Date.parse(job.started_at) + LAUNCH_JOB_MS : null };
  if (run?.status === "completed") return { ended: run.updated_at ?? null };
  return run ? { running: true, until: null } : { running: true, until: null, unlisted: true };
}
/** A read of a dispatcher run (or its jobs) that failed because GitHub holds no such run any more (deleted, expired). */
export const runGone = (e) => !!e && !e.rateLimited && (e.status === 404 || e.status === 410);
/** The dispatcher's starting markers (`ok: null`) at or after `since` with no outcome yet, oldest first. */
export function pendingMarkers(record, since) {
  const t = Date.parse(since) - CLOCK_SKEW_MS;
  return (record?.launches || []).filter((l) => l?.ok === null && Date.parse(l.at) >= t).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
/**
 * The record with the starting marker of dispatcher run `run` for `stage` stored as a lost start at `at` (its launch
 * job ended with no outcome written, launchJobState), or null when the record holds no such marker any more (its
 * launcher's claim or failure settled it).
 */
export function lostLaunch(record, { run, stage, at }) {
  const launches = Array.isArray(record?.launches) ? record.launches : [];
  const i = launches.findIndex((l) => l?.ok === null && l.run === run && l.stage === stage);
  if (i < 0) return null;
  const l = launches[i];
  return { ...record, launches: launches.map((x, k) => (k === i ? { stage: l.stage, event: l.event, ok: false, run: l.run, at, code: "lost" } : x)) };
}
/**
 * `since` (the Running label, the review request) is GitHub's time, in whole seconds; a launch entry's `at` is the
 * writing runner's clock. A runner behind GitHub's by a few seconds writes its marker or failure "before" the stint it
 * belongs to, so entries this much older than `since` still count as the stint's. A stint follows a Block and a
 * person's re-label, never seconds after the last one, so no earlier stint's entry lands inside it.
 */
export const CLOCK_SKEW_MS = 60_000;
/** The first pause after a failed start; each later one doubles it, up to START_RETRY_MAX_MS: 2, 4, 8, 16, then 30 minutes. */
export const START_RETRY_MS = 2 * 60_000;
export const START_RETRY_MAX_MS = 30 * 60_000;
/** The pause before the next try after `n` failed starts. */
export const startBackoffMs = (n) => (n >= 5 ? START_RETRY_MAX_MS : Math.min(START_RETRY_MAX_MS, START_RETRY_MS * 2 ** Math.max(0, n - 1)));

/**
 * The record with a launcher's claim that ended unseen stored as a failed start. Every claim-comment write applies it
 * first (launch.mjs writeSandboxRecord), and every reader counts through it (startFailures), so a later write never
 * erases an attempt and the count only grows: a claim (`running`, a launcher's nonce) whose lease ran out with no start
 * since it was made gets `{ok: false, code: "timeout"}` at the lease's end, and the record says `failed`: its launcher
 * was cut off. A starting marker (`ok: null`, the dispatcher's as it names a stage) is stored as a `lost` start by the
 * dispatcher once GitHub lists its launch job as ended (launchJobState, lostLaunch), never by its age.
 * Returns the same object when nothing was due.
 */
export function settleStale(record, now = Date.now()) {
  if (!record) return record;
  const kept = Array.isArray(record.launches) ? record.launches : [];
  let rec = record;
  // "No start since the claim": by the launcher's claim time (`claimedAt`), never the merged record's `at`, which the
  // started stage's own beats override.
  const claimedAt = Date.parse(rec.claimedAt);
  const started = kept.some((l) => l?.ok === true && Date.parse(l.at) >= claimedAt);
  const leaseEnd = Date.parse(rec.leaseUntil);
  // Only a launcher's claim (work or review): the sweep's claim is no launch attempt.
  if (rec.state === "running" && rec.claim && (rec.stage === "work" || rec.stage === "review") && Number.isFinite(leaseEnd) && now >= leaseEnd && !started && Number.isFinite(claimedAt)) {
    const entry = { stage: rec.stage, event: rec.event, ok: false, run: rec.run, at: new Date(leaseEnd).toISOString(), code: "timeout" };
    rec = { ...rec, state: "failed", leaseUntil: null, error: { code: "timeout", status: null }, launches: [...kept, entry].slice(-KEEP_LAUNCHES) };
  }
  return rec;
}

/**
 * The failed starts at or after `since` (the Running stint, or the review request), each `{at, code}`, oldest first:
 * the stored failures of the record as settleStale leaves it, but a quota refusal (its own streak and limit,
 * quotaBackoff).
 */
export function startFailures(record, since, now = Date.now()) {
  const t = Date.parse(since) - CLOCK_SKEW_MS;
  if (!Number.isFinite(t) || !record) return [];
  return (settleStale(record, now).launches || [])
    .filter((l) => l?.ok === false && typeof l.code === "string" && l.code !== "quota" && Date.parse(l.at) >= t)
    .map((l) => ({ at: Date.parse(l.at), code: l.code }))
    .sort((a, b) => a.at - b.at);
}
/** Starts in a row that ran past the launch job's limit before it counts as a real failure: a launch that always does is not transient. */
export const MAX_TIMEOUTS = 3;
/** How many of the latest failed starts since `since` in a row were cut off (`timeout`). */
export const timeoutsInRow = (record, since, now = Date.now()) => {
  const fails = startFailures(record, since, now);
  let n = 0;
  for (let i = fails.length - 1; i >= 0 && fails[i].code === "timeout"; i -= 1) n += 1;
  return n;
};
/** The real failed starts since `since`: every stored failure but a vendor's transient one (TRANSIENT_START); three Block. */
export const failedSince = (record, since, now = Date.now()) => startFailures(record, since, now).filter((f) => !TRANSIENT_START.includes(f.code)).length;
/** Why the starts since `since` Block, or null: three real failures, or MAX_TIMEOUTS cut-offs in a row. */
export function startsBlock(record, since, now = Date.now()) {
  if (failedSince(record, since, now) >= MAX_FAILED_STARTS) return `${MAX_FAILED_STARTS} sandbox starts failed`;
  if (timeoutsInRow(record, since, now) >= MAX_TIMEOUTS) return `${MAX_TIMEOUTS} sandbox starts in a row ran past the launch job's limit (timeout)`;
  return null;
}
/**
 * When the stage whose starts failed since `since` is tried again: the last failure plus startBackoffMs of how many
 * failed so far, or at once when the starts Block (startsBlock: the launcher then Blocks). Null when nothing failed
 * since. The Objective stays Running meanwhile (a review stays labelled), so `since` never moves.
 */
export function startRetryAt(record, since, now = Date.now()) {
  const fails = startFailures(record, since, now);
  if (!fails.length) return null;
  const last = fails.at(-1).at;
  return startsBlock(record, since, now) ? last : last + startBackoffMs(fails.length);
}
/** The vendor's own refusals: these alone hold a route's new picks (a cut-off launch says nothing about the vendor). */
export const VENDOR_DOWN = Object.freeze(["rate_limited", "unavailable"]);
/** How many of the latest failed starts since `since` in a row were the vendor refusing (VENDOR_DOWN). */
export const refusalsInRow = (record, since, now = Date.now()) => {
  const fails = startFailures(record, since, now);
  let n = 0;
  for (let i = fails.length - 1; i >= 0 && VENDOR_DOWN.includes(fails[i].code); i -= 1) n += 1;
  return n;
};
/** Whether this stage's latest starts since `since` were refused by the vendor: whether it holds its route's new picks is vendorEvidence's. */
export const transientHold = (record, since, now = Date.now()) => refusalsInRow(record, since, now) >= 1;
/** When the first of this stage's latest vendor refusals in a row since `since` was (ms), or null when its latest failed start is none. */
export function refusalStreakAt(record, since, now = Date.now()) {
  const n = refusalsInRow(record, since, now);
  return n ? startFailures(record, since, now).at(-n).at : null;
}
/**
 * What other Objectives' sandbox records (`others`, as sandboxRecord reads them) say of the vendor since `at` (ms, the
 * first refusal of an Objective's streak, refusalStreakAt), from their launches: `up` when any started at or after `at`
 * (the vendor serves others: the refusal is that Objective's own), else `trying` when a launch named since has no outcome
 * yet (a try whose answer is coming), `refused` when any was refused by the vendor since, and `none` when no other
 * Objective tried since. Runner clocks differ by a few seconds (CLOCK_SKEW_MS): the allowance widens only the evidence
 * that holds picks (`trying`, `refused`), never `up`, so a start just before the outage never releases it.
 */
export function vendorEvidence(at, others = [], now = Date.now()) {
  const launches = (others || []).flatMap((r) => (r ? settleStale(r, now).launches || [] : []));
  if (launches.some((l) => l?.ok === true && Date.parse(l.at) >= at)) return "up";
  const since = launches.filter((l) => Date.parse(l?.at) >= at - CLOCK_SKEW_MS);
  if (since.some((l) => l.ok === null)) return "trying";
  if (since.some((l) => l.ok === false && VENDOR_DOWN.includes(l.code))) return "refused";
  return "none";
}
/**
 * The stage an Objective is due for, from its state alone: work for a Running Objective with no work start since it
 * became Running, review for a non-draft PR whose review was asked for (reviewRequestOf `since`) with no review start
 * since. Null when neither. When it became Running is unknown, no work is due: a sweep fails closed.
 */
export function dueStage({ state, record, runningSince = null, review = null }) {
  if (state === "Running" && runningSince && !launchedSince(record, "work", runningSince)) return { stage: "work" };
  if (review && !review.draft && review.since && !launchedSince(record, "review", review.since)) return { stage: "review", pr: review.pr ?? null };
  return null;
}

/**
 * Which stage, if any, an event starts for an Objective (pure; the caller supplies what GitHub said):
 *   ev           launchEvent()'s result
 *   state        the Objective's state (lib/reconcile.mjs reconcile)
 *   record       its sandbox record (sandboxRecord), or null
 *   trusted      whether a comment's author is a maintainer (pushAuthor), and not Pendulum itself
 *   runningSince when the Objective's work stint began (its work lease's `since`: lib/reconcile.mjs stintOf)
 *   review       {pr, labelled, labelledAt, readyAt, since, draft} for its PR (reviewRequestOf): a labelled PR, a review
 *                event or a sweep recovering a ready mark on a Question. Null when unread
 *   headSha      the pendulum/<n> branch's head now (for a finished check)
 *   staleMs      how long a stage the record says is running holds the sandbox before it counts as gone
 * Returns {stage}, {requeue: reason} or {skip: reason}. Nothing here takes a slot: an answered Question goes back to
 * Queued and the dispatcher, the one place max_concurrent and daily_usd are decided, starts it.
 */
export function launchDecision({ ev, state, question, record = null, trusted = false, fromSelf = false, closed = false, runningSince = null, review = null, headSha = null, checksDone = false, now = Date.now(), staleMs = 4 * 3600_000 }) {
  if (ev.skip) return { skip: ev.skip };
  if (ev.kind === "stage") {
    // The running stage's own requests: only Pendulum's, and only for the claim the record still carries.
    if (!fromSelf) return { skip: "a stage event Pendulum did not send" };
    if (!record || record.claim !== ev.claim) return { skip: "not the claim the sandbox record carries" };
    if (ev.want === "token") return record.state === "running" ? { token: true } : { skip: `no stage runs (${record.state})` };
    // A base check that ends some Objective's wait on the default branch's red (base-wait.mjs baseCheckTick): its tick now.
    if (ev.want === "tick") return { tick: "its stage's check of the default branch's head ends a wait on that branch's red" };
    // Only a running work or review stage validates heads, so only it asks for a dispatched run (cross-OS CI's, a path
    // check's: the review stage validates path checks too): one whose lease still holds.
    if (ev.want === "cross-os") return (record.stage === "work" || record.stage === "review") && stageHolds(record, now, staleMs) ? { crossOs: true } : { skip: `no work or review stage runs (${record.stage ?? "none"}, ${record.state}${record.state === "running" ? ", its lease ran out" : ""})` };
    if (record.state !== "ended") return { skip: `the stage has not ended (${record.state})` };
    if (closed) return { stop: true };
    // The next step: a stage now due (the review the work asked for, a pick that came while the work ran), else stop.
    return dueStage({ state, record, runningSince, review }) || { stop: true };
  }
  // The per-Objective concurrency group serialises launchers; a stage still running in the sandbox outlives its
  // launcher, so the record says whether one holds it. Past staleMs the holder is taken for gone.
  if (stageHolds(record, now, staleMs)) return { skip: `stage ${record.stage} is running in the sandbox since ${logTime(record.at)}` };
  if (ev.kind === "swept") {
    // A stage that stopped to wait for CI on its branch's head, whose checks finished with no launch (the event lost).
    if (record?.waiting === "checks" && record.head && record.head === headSha && checksDone) return { stage: record.stage };
    // The dispatcher's pick, or its sweep re-launching an event that was lost: each stage once per cue.
    if (state === "Running" && !runningSince) return { skip: "Running since an unknown time: nothing starts on a guess" };
    if (state === "Running" && launchedSince(record, "work", runningSince)) return { skip: "work already started for this Running stint" };
    const stuck = state === "Running" ? startsBlock(record, runningSince, now) : null;
    if (stuck) return { block: `${stuck} since it became Running` };
    // A review whose starts keep failing Blocks too: one request, three strikes. A vendor's refusals never do.
    const stuckReview = state === "In review" && review?.since && !launchedSince(record, "review", review.since) ? startsBlock(record, review.since, now) : null;
    if (stuckReview) return { block: `${stuckReview.replace("sandbox starts", "sandbox review starts")} since the review was asked for` };
    return dueStage({ state, record, runningSince, review }) || { skip: `${state}: nothing to start` };
  }
  if (ev.kind === "comment") {
    if (!ev.human) return { skip: "a comment by a bot" };
    if (!trusted) return { skip: "a comment by someone who is not a maintainer" };
    if (prQuestion(question)) return { skip: "the Question waits for its PR to be marked ready" };
    if (question && !afterQuestion(ev, question.at)) return { skip: "the comment did not follow the Question" };
    // A maintainer's comment on a Question may be its answer: back to Queued once the answer check lets it through
    // (launch.mjs, lib/answer-check.mjs), as re-applying the label does.
    return state === "Question" ? { requeue: "a maintainer answered the Question" } : { skip: `${state}: a comment starts nothing` };
  }
  if (ev.kind === "checks") {
    // Only a stage that stopped to wait for CI on this very head resumes, and only while it is still the branch's head.
    if (!ev.sha || ev.sha !== headSha) return { skip: "not the pendulum branch's head" };
    if (record?.waiting === "checks" && record.head === ev.sha) return { stage: record.stage };
    // CI finished on an In-review PR's head with no stage waiting: the PR may be reviewed and green now, so the
    // dispatcher's merge pass runs on this event rather than on GitHub's cron.
    if (state === "In review") return { tick: "CI finished on the In-review PR's head; the dispatcher's merge pass runs" };
    return { skip: "no stage waits on checks for this head" };
  }
  if (ev.kind === "review") {
    if (ev.draft) return { skip: "a draft PR: the reviewer waits for a human to mark it ready" };
    // The worker marks its PR ready and then labels it; only a person marking it ready is a cue (review.mjs).
    if (ev.ready && !ev.human) return { skip: "ready_for_review is not a review cue" };
    if (review) {
      if (!ev.ready && !review.labelled) return { skip: "the review label is no longer on the PR" };
      // One start per request, whichever event (labeled, ready_for_review) or process (the Action, the sweep) saw it.
      if (launchedSince(record, "review", review.since)) return { skip: "a review already started since it was asked for" };
    } else if (ev.at && launchedSince(record, "review", ev.at)) return { skip: "a review already started after this event" };
    return { stage: "review", pr: ev.pr ?? null };
  }
  return { skip: `unknown event kind ${ev.kind}` };
}

/**
 * Whether the sweep names an Objective again because its stage waits on CI that has finished (the check event lost):
 * the record waits on checks for `head`, which is still the branch's head, the checks on it are done, and the record
 * has waited longer than `graceMs` (the event's own launch gets that long).
 */
export function checksResume(record, { headSha, checksDone, now = Date.now(), graceMs }) {
  return record?.waiting === "checks" && !!record.head && record.head === headSha && !!checksDone && now - Date.parse(record.at) > graceMs;
}

/** How the Question whether a project is done (decideExit `whole`, #1780) is answered, wherever a person reads of it. */
export const WHOLE_ANSWER = "if you agree, close this issue as completed. If something is missing, say what in a comment on it: that starts another run";

/**
 * Where a Question is answered (#344): `issue` when it was asked on the issue (`askOnIssue`: the plan-time Question) or
 * has no PR, where a maintainer's comment answers it; else `pr`, where the answer is a comment and then the PR marked
 * ready. applyExit chooses the notice's text by it (session.mjs questionComments) and writes it into the notice's marker
 * (questionMarker), and the dispatcher resumes on a comment only a Question of form `issue` (questionFormOf), so the
 * notice and the resume never disagree.
 */
export const questionForm = ({ pr = null, askOnIssue = false } = {}) => (askOnIssue || !pr ? "issue" : "pr");
/** A Question asked on the PR waits for ready. An issue Question can be answered by a comment alone. */
export const prQuestion = (question) => question?.form === "pr";
/** The Question notice's marker: one comment per run (`runId`), the form (questionForm) its last field. */
export const questionMarker = (issue, { stage, runId, form }) => marker(issue, "question", `${stage}:${runId}:${form}`);
const QUESTION_NOTICE = /^<!-- pendulum:(\d+):question:\S*:(issue|pr) -->/;
/**
 * The form (questionForm) of the Question asked at `since` (the issue's last pendulum:question label), read from
 * Pendulum's notice on the issue posted or edited since; null when there is none (a Question its PR asks often has no
 * notice on the issue: its review request is the notice). Pendulum's own (ownRecord: its login, or its own App, as
 * local mode's serve and run post them, app-token.mjs noticeMinter), or a person's who can push: `pendulum deliver`
 * after a `--here` run posts its Question with the person's own token, and the Action resumes it. Any other App or
 * bot, or a person who cannot push, writes no notice. The latest one counts.
 */
export function questionFormOf(comments, { issue, since }) {
  const at = Date.parse(since);
  if (!Number.isFinite(at)) return null;
  let best = null;
  for (const c of comments || []) {
    const m = QUESTION_NOTICE.exec(c?.body || "");
    if (!m || Number(m[1]) !== Number(issue) || !(ownRecord(c) || (c.user?.type === "User" && pushAuthor(c)))) continue;
    const t = Math.max(Date.parse(c.created_at) || 0, Date.parse(c.updated_at) || 0);
    if (t >= at && (!best || t > best.t)) best = { t, form: m[2] };
  }
  return best?.form ?? null;
}

/** Only a comment made after the Question can answer it. Editing an older comment does not make it new. */
export const afterQuestion = (comment, since) => Date.parse(comment.created_at ?? comment.at) > Date.parse(since);

/** How long the sweep leaves a sandbox whose stage ended moments ago to its launcher's end, which answers it first. */
export const END_GRACE_MS = 10 * 60_000;
/**
 * What the sweep does with one of Pendulum's Objective sandboxes (tags `pendulum=objective`, this repository's id;
 * the caller lists only those). `issue` is the Objective (null when GitHub has none by that number), `state` its
 * state, `record` its sandbox record, `holds` whether a stage holds the sandbox now. Returns
 * `{destroy: reason, collect}` (collect: the record's stage left a usage tarball not yet collected), `{stop: reason,
 * collect}` (the record's own sandbox, running with no stage holding it on an Objective neither Running nor In review)
 * or `{keep: reason, until}`: `until` (ms) is when time alone makes a kept sandbox the sweep's (an end's or a new
 * sandbox's grace; a stopped one's idle days, `idle: true`), the sweep's own next run (sweep.mjs sweepWaits).
 * A sandbox no record names, younger than `graceMs`, is kept: a launcher may be between creating it and recording it.
 */
export function sweepDecision({ sandbox, issue, state, record, holds, now = Date.now(), idleMs, graceMs, endGraceMs = END_GRACE_MS }) {
  if (holds) return { keep: "a stage holds it" };
  const mine = record?.id === sandbox.id;
  // A stage that said it ended moments ago: the launcher's end answers it (collects its usage, stops the sandbox, books
  // its cost) within a launch job's time. The sweep a stage's own Block runs leaves it to that end, so the usage comes
  // out once; an end whose event was lost is the sweep's after the grace.
  if (mine && record.state === "ended" && now - Date.parse(record.at) < endGraceMs) return { keep: "its stage ended moments ago; the launcher's end answers it", until: Date.parse(record.at) + endGraceMs };
  // The grace is for a sandbox no record names yet; the record's own sandbox is judged by the record at once, so a
  // short Objective's sandbox goes when it closes, not an hour later.
  if (!mine && now - Date.parse(sandbox.createdAt) < graceMs) return { keep: "created moments ago", until: Date.parse(sandbox.createdAt) + graceMs };
  const collect = mine && typeof record.claim === "string" && !!record.claim && record.collected !== true && typeof record.home === "string";
  if (!issue || issue.state !== "open" || issue.pull_request) return { destroy: "its Objective is closed", collect };
  if (!record) return { destroy: "no sandbox record names it", collect: false };
  if (!mine) return { destroy: "its Objective's record names another sandbox", collect: false };
  if (state === "Running" || state === "In review") return { keep: `the Objective is ${state}` };
  // Running with no stage holding it, on an Objective off the Running and review path (a Block for a vanished stage, a
  // stage that died, a stop that failed): an end never answered. It stops, and its vendor cost is booked, as a stage's
  // end would do; the stopped sandbox then waits out the idle days like any other.
  if (sandbox.state === "running") return { stop: `running with no stage holding it, the Objective ${state}`, collect };
  const last = Date.parse(record.at) || Date.parse(sandbox.createdAt);
  if (sandbox.state === "stopped" && now - last > idleMs) return { destroy: `stopped ${Math.floor((now - last) / 86_400_000)} days, the Objective ${state}`, collect };
  return { keep: `${sandbox.state}, the Objective ${state}`, ...(sandbox.state === "stopped" && Number.isFinite(last) ? { until: last + idleMs, idle: true } : {}) };
}

/** How long an Objective waits, from the first start the vendor refused for its quota, before it is handed back Blocked. */
export const QUOTA_WAIT_MS = 90 * 60_000;
/** The waits between tries after a quota refusal: the first, the second, then every later one. */
export const QUOTA_BACKOFF_MS = Object.freeze([5 * 60_000, 10 * 60_000, 20 * 60_000]);
/** Refused tries in one streak before it is handed back, however fast they came (the backoff fits 7 in the wait). */
export const QUOTA_MAX_TRIES = 8;
/**
 * A streak older than this is a past episode's (the Objective was Blocked or stopped another way in between), so a
 * refusal now starts a new one. Between the wait's end and this, a late try (the dispatcher's cron fired late) gives up.
 */
export const QUOTA_STREAK_MS = 24 * 3600_000;

/**
 * The next step after the vendor refused a start for its quota (SandboxError `quota`, HTTP 402), from the record's
 * `quota` ({since, tries, retryAt}: the streak so far, or none). The streak goes on from its first refusal (`since`)
 * until a start succeeds (which clears it) or QUOTA_STREAK_MS has passed; how late the retry came does not restart it.
 * Returns {since, tries, retryAt} (try again at retryAt, never past since + the wait) or {giveUp: true, since, tries,
 * waitedMs} once the wait is spent or QUOTA_MAX_TRIES refusals are counted.
 */
export function quotaBackoff(prev, now = Date.now()) {
  const first = Date.parse(prev?.since);
  const going = Number.isFinite(first) && first <= now && now - first < QUOTA_STREAK_MS;
  const since = going ? new Date(first).toISOString() : new Date(now).toISOString();
  const tries = (going && Number.isSafeInteger(prev.tries) && prev.tries > 0 ? prev.tries : 0) + 1;
  const waitedMs = now - Date.parse(since);
  if (waitedMs >= QUOTA_WAIT_MS || tries >= QUOTA_MAX_TRIES) return { giveUp: true, since, tries, waitedMs };
  const step = QUOTA_BACKOFF_MS[Math.min(tries, QUOTA_BACKOFF_MS.length) - 1];
  return { since, tries, retryAt: new Date(Math.min(now + step, Date.parse(since) + QUOTA_WAIT_MS)).toISOString() };
}

/** Whether the record says the Objective waits out a quota refusal now: its retry time not reached. */
export const quotaWaiting = (record, now = Date.now()) => Number.isFinite(Date.parse(record?.quota?.retryAt)) && now < Date.parse(record.quota.retryAt);

/**
 * The dispatcher's own next tick (workflow-template.yml `wake`). Each run lists its deadlines: `{issue, kind, at}`, a
 * moment at which only time, not an event, changes what the dispatcher does. A wake job sleeps only to these kinds:
 * - `lease`: a sandbox stage's lease end plus WAKE_SLACK_MS (a stage that died silently frees its Objective then);
 * - `quota`: the retry time of a start the vendor's quota refused (the launcher handed the wait over);
 * - `start-retry`: the next try of a stage whose start failed another way (startRetryAt), three strikes then Blocked;
 * - `daily-cap`: the next 00:00 UTC, when daily_usd held Queued work back;
 * - `retry`: a read this run could not make, read again soon; never armed by a run a retry wake started;
 * - `rate-limit`: GitHub's primary rate limit met spent this run, read again just after its reset (rateLimitDeadlines),
 *   in place of any `retry`; a run such a wake (or a `retry` wake) started that meets it spent again arms the next one;
 * - `third-party`: a review stage's wait for a third-party reviewer reaching its bound (third-party-review.mjs);
 * - `job-grace`: the expiry of a work stint's lease on the runners (reconcile.mjs LEASE_MS) with no work job alive:
 *   a job that never started, or ended with no tick of its own, is judged then.
 * The rest are their owners' (an event's launch, a local loop's serve) and the cron's backstop; the run lists them so
 * its log shows every wait: `launch-grace`, `review-grace`, `checks-grace`, `answer-grace`, `local-pause`.
 * On the sandbox route the sweep and the image job arm wakes of their own, whose tick runs the sweep:
 * - `sweep`: a sweep wait of minutes (a stage's end grace, a new sandbox's grace, a superseded image's last minutes,
 *   the rest of a run that reached a cap), on every repository.
 * Every wake's tick is a `workflow_dispatch`, so it also ticks the dispatcher.
 */
export const DISPATCH_WAKE_KINDS = Object.freeze(["lease", "quota", "start-retry", "daily-cap", "retry", "rate-limit", "third-party", "job-grace"]);
/** Every kind a wake job is named for and its tick carries (parseWake reads only these). */
export const WAKE_KINDS = Object.freeze([...DISPATCH_WAKE_KINDS, "sweep"]);
/**
 * The kinds a repository's dispatcher arms. A public repository's Actions minutes are free, so it sleeps to every kind. A private
 * one pays for each sleeper's minutes, so it sleeps only to the short ones (`quota`, `start-retry`, `retry`, `rate-limit`, `job-grace`; a
 * a primary rate limit's reset is within GitHub's hour-long window, an untimed limit's doubling wait grows past it only after about an
 * hour of refusals with no event between, and without its wake every Objective waits for the cron); a stage's lease end,
 * the UTC day's turn, which can keep a sleeper up for hours, and a third-party reviewer's wait's bound, whose sleeper would bill
 * the minutes the wait frees, wait for an event or GitHub's cron backstop there. A merge-order wait has no bound: it ends on an
 * event (dispatch.mjs tickScope) or, when its holder stops within a tick, on that tick's `retry`. An unknown visibility counts as private.
 */
export const wakeKinds = (isPublic) => (isPublic === true ? DISPATCH_WAKE_KINDS : Object.freeze(["quota", "start-retry", "retry", "rate-limit", "job-grace"]));
/** The kinds the sweep and the image job arm: `sweep` only, minutes each, so on every repository. */
export const SWEEP_WAKE_KINDS = Object.freeze(["sweep"]);
/** A wake fires at most this long after its deadline, and covers any deadline this long after its own. */
export const WAKE_SLACK_MS = 60_000;
/** How soon a `retry` wake reads again. */
export const RETRY_WAKE_MS = 2 * 60_000;
/** When a read that met GitHub's primary rate limit spent until `resetAt` (ms) is made again: WAKE_SLACK_MS past the reset, never sooner than RETRY_WAKE_MS from `now`, so a stale or misread reset cannot spin wakes. */
export const rateLimitRetryAt = (resetAt, now) => Math.max(resetAt + WAKE_SLACK_MS, now + RETRY_WAKE_MS);

/**
 * A tick's deadlines once GitHub's rate limit refused it, `spentAt` (ms) the earliest time its quotas are asked again
 * (dispatch.mjs tickLimit; null when none): every `retry`, which would meet the same limit in RETRY_WAKE_MS, gives way
 * to one `rate-limit` deadline at rateLimitRetryAt, a time already past included. `untimed`: GitHub named no time for
 * it, so the wakes that keep meeting it wait longer each time (nextWake). Unchanged when nothing refused.
 */
export function rateLimitDeadlines(deadlines, spentAt, now, { untimed = false } = {}) {
  if (!Number.isFinite(spentAt)) return deadlines;
  return [...deadlines.filter((d) => d.kind !== "retry"), { issue: null, kind: "rate-limit", at: new Date(rateLimitRetryAt(spentAt, now)).toISOString(), ...(untimed ? { untimed } : {}) }];
}

/** The longest one wake job sleeps (hosted runners end a job at six hours): a later deadline is reached in hops. */
export const WAKE_MAX_SLEEP_S = 350 * 60;

/**
 * When an armed wake actually ticks (ms), or null when that is not known yet: a sleep is capped at WAKE_MAX_SLEEP_S from
 * its job's start, so a wake named for a deadline further out ticks at that cap (a plain hop) and never at its name. A
 * wake not started yet with such a deadline has no known tick, so it covers nothing.
 */
export function wakeFiresAt({ at, startedAt = null }, now = Date.now()) {
  const t = Date.parse(at);
  const cap = WAKE_MAX_SLEEP_S * 1000;
  if (!Number.isFinite(t)) return null;
  const s = Date.parse(startedAt);
  if (Number.isFinite(s)) return Math.min(t, s + cap);
  return t - now <= cap ? t : null;
}

/** The next 00:00 UTC after `now` (ms), when today's spend starts over. */
export const nextUtcMidnight = (now) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

// Every kind a wake is armed for: a kind this does not read is a sleeper the dispatcher never sees, so they pile up.
const WAKE = new RegExp(`^(${WAKE_KINDS.join("|")})(?:\\.(\\d+))? (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z)$`);
/**
 * A wake's `{kind, at}` from its job name (`wake (<kind> <iso>)`) or its tick's `wake` input (`<kind> <iso>`); else null.
 * With `step` when its kind carries one (`rate-limit.<step>`, wakeKindText).
 */
export function parseWake(text) {
  const m = WAKE.exec(String(text ?? "").replace(/^wake \((.*)\)$/, "$1"));
  return m && Number.isFinite(Date.parse(m[3])) ? { kind: m[1], at: m[3], ...(m[2] ? { step: Number(m[2]) } : {}) } : null;
}

/** A wake's kind as its job's name and its tick's input carry it (parseWake): with its `step`, when it has one. */
export const wakeKindText = (wake) => (wake.step ? `${wake.kind}.${wake.step}` : wake.kind);

/**
 * An `untimed` rate-limit deadline (rateLimitDeadlines) as this run arms it: GitHub asks for exponentially longer waits
 * from a client it keeps limiting without naming a time, so each `rate-limit` wake in a row that meets such a limit
 * doubles the wait, `step` counting them from 1 (RETRY_WAKE_MS, then twice that, and so on). A wake of another kind, a
 * time GitHub gave or a tick it refused nothing starts over. Any other deadline as it is.
 */
function steppedDeadline(d, firedBy, now) {
  if (d?.kind !== "rate-limit" || d.untimed !== true) return d;
  const step = firedBy?.kind === "rate-limit" && firedBy.step ? firedBy.step + 1 : 1;
  return { ...d, step, at: new Date(Math.max(Date.parse(d.at), now + RETRY_WAKE_MS * 2 ** (step - 1))).toISOString() };
}

/**
 * The one wake this run arms, `{kind, at, issue}`, or null. Only `kinds` (wakeKinds), only deadlines still ahead of `now`, the
 * earliest first. None when a wake already queued or sleeping (`armed`, from the job names) fires before it or within
 * WAKE_SLACK_MS after it: that wake's tick arms the rest, so sleepers never pile up and none is cancelled (but a `rate-limit` sleeper by a
 * newer one: workflow-template.yml `wake`, its concurrency group). A run a
 * wake started (`firedBy`, its tick's input) never arms that same deadline again (a runner clock behind the sleeper's
 * would loop on it), nor any retry after a retry wake (a read that keeps failing waits for the next event or the cron).
 * A `rate-limit` deadline is armed after either: it is at the time GitHub gave, at least RETRY_WAKE_MS ahead, or, when
 * GitHub named none, at a wait that doubles with each such wake in a row (steppedDeadline; the wake carries its `step`). A run
 * that could not list the armed wakes takes none as armed (dispatch.mjs armWake).
 */
export function nextWake(deadlines, { now = Date.now(), armed = [], firedBy = null, kinds = WAKE_KINDS } = {}) {
  const fired = firedBy ? Date.parse(firedBy.at) : NaN;
  const ahead = (deadlines || [])
    .map((d) => steppedDeadline(d, firedBy, now))
    .filter((d) => kinds.includes(d?.kind) && Date.parse(d.at) > now)
    .filter((d) => !(firedBy?.kind === d.kind && (d.kind === "retry" || Date.parse(d.at) === fired)));
  if (!ahead.length) return null;
  const first = ahead.reduce((a, b) => (Date.parse(b.at) < Date.parse(a.at) ? b : a));
  const at = Date.parse(first.at);
  // A wake covers this deadline when it ticks after now and no later than the slack past it: by when it ticks, not by
  // its name, since a hop ticks long before the deadline it is named for.
  if ((armed || []).some((w) => {
    const fires = wakeFiresAt(w, now);
    return fires !== null && fires > now && fires <= at + WAKE_SLACK_MS;
  })) return null;
  return { kind: first.kind, at: new Date(at).toISOString(), issue: first.issue ?? null, ...(first.step ? { step: first.step } : {}) };
}

/** Event time to command start, in milliseconds, or null when either end is unknown. */
export function dispatchLatency(eventAt, commandAt) {
  const a = Date.parse(eventAt);
  const b = Date.parse(commandAt);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
}

/**
 * Milliseconds per sub-step of a launch or a dispatcher tick, in the order they ran: `mark(name)` books the time since
 * the last mark (or the start) to `name`, adding to it when a step repeats. `phase(p)` is the same clock booking under
 * `p.<name>`, so a launch that ends one stage and starts the next keeps the end's steps apart from the start's. The job
 * log's timing line and a launch's record entry (`ms`) carry it, so a drill reads where the time went without the job
 * log's timestamps.
 */
export function stopwatch(now = Date.now) {
  let last = now();
  const ms = {};
  const view = (prefix) => ({
    ms,
    mark(name) {
      const t = now();
      const key = `${prefix}${name}`;
      ms[key] = (ms[key] ?? 0) + (t - last);
      last = t;
    },
    phase: (p) => view(`${prefix}${p}.`),
  });
  return view("");
}

/** The three longest sub-steps of a stopwatch's `ms`, longest first, in whole seconds, none under one: what a tick waited on. */
export const longestSteps = (ms) =>
  Object.entries(ms || {})
    .filter(([, v]) => Math.round(v / 1000) > 0)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([k, v]) => `${k} ${Math.round(v / 1000)} s`)
    .join(", ");

/** The log's line for a stopwatch's `ms`: each sub-step in order, in seconds, then their sum. */
export function timingLine(ms) {
  const steps = Object.entries(ms || {}).filter(([, v]) => Number.isFinite(v));
  const s = (v) => `${(v / 1000).toFixed(1)} s`;
  return steps.length ? `${steps.map(([k, v]) => `${k} ${s(v)}`).join(", ")}; total ${s(steps.reduce((a, [, v]) => a + v, 0))}` : "";
}

/** `fn` over `items`, at most `size` at a time, results in the items' order. */
export async function pooled(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, size), items.length) }, lane));
  return out;
}
