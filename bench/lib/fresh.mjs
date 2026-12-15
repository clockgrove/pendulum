// The release check's repositories (bench/drill.mjs --run-selected, --run): each scenario runs on a public repository
// of its own in the clockgrove organization, made for it as the check starts and deleted once it passes. Its starting
// state is bench/fresh-repo/ (the files of its first commit, with the Pendulum workflow rendered over them by the version
// under test's own setup) and the constants below (its settings, variables and secrets), read once from the practice
// repository clockgrove/pendulum-scratch-5; Pendulum's own setup (plugin/scripts/setup.mjs) applies its labels, its
// ruleset and its read-only default token. Pendulum's App is installed on every repository of the organization, so a new
// one has it from the start. bench/README.md, Release check.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ensureLabel, repoOf, rest } from "../../plugin/scripts/lib/github.mjs";
import { applyDefaultToken, applyProtection, LABELS } from "../../plugin/scripts/setup.mjs";
import { mediumBase } from "./medium.mjs";
import { renderWorkflowIn } from "./render.mjs";
import { CHECK, withEnvLine } from "./scenarios.mjs";

const run = promisify(execFile);

/** The organization every bench repository is made in, and the only one a bench repository is ever deleted from. */
export const BENCH_ORG = "clockgrove";
/** The start of every bench repository's name: `pendulum-bench-<run>-<scenario>` (benchName). */
export const BENCH_PREFIX = "pendulum-bench-";
/** The topic every bench repository carries from its first moment (createBenchRepo sets it right after the create). */
export const BENCH_TOPIC = "pendulum-bench";
/** GitHub's longest repository name. */
export const NAME_MAX = 100;
/** The starting tree of a bench repository: the files of its first commit, by repository path. */
export const TEMPLATE_DIR = fileURLToPath(new URL("../fresh-repo/", import.meta.url));

/**
 * The repository settings, as clockgrove/pendulum-scratch-5 has them (read 2026-12-14). The squash commit's title and
 * body are setup's protection step's (the PR's title and body).
 */
export const REPO_SETTINGS = Object.freeze({
  has_issues: true,
  has_projects: false,
  has_wiki: false,
  has_discussions: false,
  allow_squash_merge: true,
  allow_merge_commit: true,
  allow_rebase_merge: true,
  allow_auto_merge: false,
  allow_update_branch: false,
  delete_branch_on_merge: false,
  merge_commit_title: "MERGE_MESSAGE",
  merge_commit_message: "PR_TITLE",
});
/** Pendulum's App: its id, as the PENDULUM_APP_ID variable and secret carry it. */
export const APP_ID = 5487746;
/** The repository variables, as clockgrove/pendulum-scratch-5 has them; PENDULUM_MAX_CONCURRENT is each scenario's (freshPlan). */
export const VARIABLES = Object.freeze({ PENDULUM_APP_ID: String(APP_ID), PENDULUM_TIME_ZONE: "America/Los_Angeles", PENDULUM_VALIDATION: "npm test" });
/** The organization secrets (selected visibility) a bench repository is added to: those clockgrove/pendulum-scratch-5 is in. */
export const ORG_SECRETS = Object.freeze(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "COPILOT_GITHUB_TOKEN", "PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"]);
/** The wait GitHub documents for a secondary rate limit that names none (Retry-After absent): at least a minute. */
export const SECONDARY_WAIT_MS = 60_000;
/** How long one repository's making may take, rate-limit waits included, before its scenario fails as not started. */
export const MAKE_MINUTES = 30;

/**
 * Whether GitHub's repository `r` (as `GET repos/...` or the organization's repository list gives it) is a bench
 * repository: in BENCH_ORG, named with BENCH_PREFIX, and carrying BENCH_TOPIC. The only test a deletion passes.
 */
export const isBenchRepo = (r) => String(r?.owner?.login ?? "").toLowerCase() === BENCH_ORG && typeof r?.name === "string" && r.name.startsWith(BENCH_PREFIX) && Array.isArray(r.topics) && r.topics.includes(BENCH_TOPIC);

/** Whether `full` (OWNER/NAME) names a bench repository by its name alone: what a scenario checks before any GitHub call. */
export const benchNamed = (full) => {
  const [owner, name, ...more] = String(full ?? "").split("/");
  return !more.length && String(owner).toLowerCase() === BENCH_ORG && typeof name === "string" && name.startsWith(BENCH_PREFIX) && name.length > BENCH_PREFIX.length;
};

/** A check's run id: its UTC month, day, hour and minute and three random hex digits, `MMDD-HHMM-xxx`. */
export const runId = (now = new Date(), random = randomBytes(2).toString("hex").slice(0, 3)) => {
  const iso = now.toISOString();
  return `${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}-${random}`;
};

/** The full name of run `run`'s repository for `scenario` (`role`: a second repository's, such as "blocker"); throws past NAME_MAX. */
export const benchName = (run, scenario, role = "") => {
  const name = `${BENCH_PREFIX}${run}-${scenario}${role ? `-${role}` : ""}`;
  if (name.length > NAME_MAX) throw new Error(`${name} is longer than GitHub's ${NAME_MAX}-character repository name`);
  return `${BENCH_ORG}/${name}`;
};

/**
 * What scenario `s` starts from (its `fresh`, over the defaults): `queue`, whether the ruleset has the merge queue;
 * `settings`, the repository settings; `env`, the Pendulum workflow's env lines it sets; `files(read)`, the starting files it
 * replaces (`read(path)` gives the template's text), as `{path: text}`; `variables`, PENDULUM_MAX_CONCURRENT among them, as
 * many as the scenario has Objectives, so none of them waits for a slot; `second`, whether it has a second repository (the
 * name it plays, such as "blocker"), else null.
 */
export function freshPlan(s) {
  const f = s?.fresh ?? {};
  return {
    queue: f.queue !== false,
    settings: { ...REPO_SETTINGS, ...(f.settings ?? {}) },
    env: { ...(f.env ?? {}) },
    files: typeof f.files === "function" ? f.files : () => ({}),
    variables: { ...VARIABLES, PENDULUM_MAX_CONCURRENT: String(Math.max(1, (s?.bases ?? []).length)) },
    second: f.second ?? null,
  };
}

/**
 * How long to wait before sending again a call GitHub's rate limit turned away (`e`, a GitHubError of
 * plugin/scripts/lib/github.mjs, `rateLimited` decided there by status and headers alone): its Retry-After or spent quota's
 * reset (`waitMs`), else the quota's recorded reset (`resetAt`), else the minute GitHub documents. null when `e` is no
 * rate limit: it is thrown.
 */
export const rateWaitMs = (e, now = Date.now()) => {
  if (e?.rateLimited !== true) return null;
  if (Number.isFinite(e.waitMs)) return e.waitMs;
  if (Number.isFinite(e.resetAt)) return Math.max(0, e.resetAt - now);
  return SECONDARY_WAIT_MS;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `fn()`, sent again after each rate limit (rateWaitMs) until `deadlineAt`; any other failure is thrown. */
async function patient(what, fn, { deadlineAt, log }) {
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      const wait = rateWaitMs(e);
      if (wait === null || Date.now() + wait > deadlineAt) throw e;
      log(`${what}: rate limited (HTTP ${e.status}); again in ${Math.ceil(wait / 1000)} s`);
      await sleep(wait);
    }
  }
}

/**
 * The organization's installation of Pendulum's App and why a bench repository would not have it, or null when it
 * covers every repository (repository_selection "all"). Read only, with the gh login (admin:org).
 */
export async function appCoverage() {
  const list = (await rest(`orgs/${BENCH_ORG}/installations?per_page=100`))?.installations ?? [];
  const app = list.find((i) => i.app_id === APP_ID);
  if (!app) return `Pendulum's App (id ${APP_ID}) is not installed on ${BENCH_ORG}`;
  return app.repository_selection === "all" ? null : `Pendulum's App (${app.app_slug}, installation ${app.id}) covers only selected repositories of ${BENCH_ORG}, so a new bench repository would not have it: set it to all repositories`;
}

/** Every bench repository in BENCH_ORG (isBenchRepo), as GitHub lists them. */
export async function benchRepos() {
  return ((await rest(`orgs/${BENCH_ORG}/repos?type=public&per_page=100`, { paginate: true })) ?? []).filter(isBenchRepo);
}

/**
 * Deletes `full` once GitHub's record of it says it is a bench repository (isBenchRepo); refuses any other. True when
 * it is gone (a 404 is gone already).
 */
export async function deleteBenchRepo(full, { log = () => {} } = {}) {
  const r = await rest(`repos/${full}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  if (!r) return true;
  if (!isBenchRepo(r)) throw new Error(`${full} is not a bench repository (${BENCH_ORG}, ${BENCH_PREFIX}*, topic ${BENCH_TOPIC}): never deleted`);
  await patient(`delete ${full}`, () => rest(`repos/${full}`, { method: "DELETE" }), { deadlineAt: Date.now() + MAKE_MINUTES * 60_000, log });
  log(`deleted ${full}`);
  return true;
}

/**
 * Makes bench repository `full` for a scenario's plan (freshPlan): created public with BENCH_TOPIC at once; for a second
 * repository (`bare`) nothing else. Otherwise: its settings; its first commit, the template with the plan's files and env
 * lines and the Pendulum workflow rendered over it by `plugin` (the commit `sha`'s own plugin/, pinned there and labelled
 * `label`, as bench/lib/render.mjs renders), pushed to main; then setup's labels, ruleset (the merge queue unless the plan
 * drops it; the required check CHECK, CI's `test` job) and read-only default token; its variables; its organization secrets. Every call is sent again
 * after a rate limit (patient). `onCreated(full)` is told the moment it exists. Returns GitHub's repository.
 */
export async function createBenchRepo(full, { plan, sha, label, plugin, bare = false, log = () => {}, onCreated = () => {} }) {
  const deadlineAt = Date.now() + MAKE_MINUTES * 60_000;
  const call = (what, fn) => patient(`${full}: ${what}`, fn, { deadlineAt, log });
  const repo = repoOf(full);
  const found = () => rest(`repos/${full}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  const made = await call("create", () => rest(`orgs/${BENCH_ORG}/repos`, { method: "POST", body: { name: repo.name, visibility: "public", description: `Pendulum bench: ${bare ? "a second repository of" : "the repository of"} one release-check scenario; deleted once it passes`, has_issues: true, has_projects: false, has_wiki: false, auto_init: false }, landed: found }));
  onCreated(full);
  await call("topic", () => rest(`repos/${full}/topics`, { method: "PUT", body: { names: [BENCH_TOPIC] } }));
  if (bare) return made;
  await call("settings", () => rest(`repos/${full}`, { method: "PATCH", body: plan.settings }));
  await call("first commit", () => firstCommit(full, { plan, sha, label, plugin }));
  for (const [name, color, description] of LABELS) await call(`label ${name}`, () => ensureLabel(repo, name, color, description, {}));
  await call("ruleset", () => applyProtection(repo, { ciChecks: [CHECK], queue: plan.queue }, {}));
  await call("default token", () => applyDefaultToken(repo, {}));
  for (const [name, value] of Object.entries(plan.variables)) await call(`variable ${name}`, () => rest(`repos/${full}/actions/variables`, { method: "POST", body: { name, value } }));
  for (const name of ORG_SECRETS) await call(`secret ${name}`, () => rest(`orgs/${BENCH_ORG}/actions/secrets/${name}/repositories/${made.id}`, { method: "PUT" }));
  return made;
}

/**
 * The template's files as the plan starts from them (`{path: text}`): the plan's files over the template's, and the
 * Pendulum workflow with each of the plan's env lines set (withEnvLine).
 */
export function startingFiles(plan, template = mediumBase(TEMPLATE_DIR)) {
  const files = Object.fromEntries(template.map((f) => [f.path, f.content.toString("utf8")]));
  Object.assign(files, plan.files((path) => files[path] ?? null));
  const wf = ".github/workflows/pendulum.yml";
  for (const [key, value] of Object.entries(plan.env)) files[wf] = withEnvLine(files[wf], key, `  ${key}: ${JSON.stringify(String(value))}`);
  return files;
}

/** The first commit on `full`'s main: startingFiles, the workflow rendered by `plugin`'s setup, pushed with git. */
async function firstCommit(full, { plan, sha, label, plugin }) {
  const dir = mkdtempSync(join(tmpdir(), "pendulum-bench-repo-"));
  try {
    const tree = join(dir, "tree");
    for (const [path, text] of Object.entries(startingFiles(plan))) {
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      writeFileSync(join(tree, path), text);
    }
    const git = (...args) => run("git", ["-C", tree, ...args], { maxBuffer: 16 * 1024 * 1024 });
    await git("init", "-q", "-b", "main");
    await git("remote", "add", "origin", `https://github.com/${full}.git`);
    await renderWorkflowIn(tree, { repo: full, plugin, sha, label });
    await git("add", "-A");
    await git("commit", "-q", "-m", `The starting state of a Pendulum bench repository, pinned at ${label}`);
    await git("push", "-q", "origin", "main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
