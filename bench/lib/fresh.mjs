// The release check's repositories (bench/drill.mjs --run-selected, --run): each scenario runs on a public repository
// of its own in the clockgrove organization, made for it as the check starts and deleted once it passes. Its starting
// state is bench/fresh-repo/ (the files of its first commit, with the Pendulum workflow rendered over them by the version
// under test's own setup) and the constants below (its settings, variables and secrets); Pendulum's own setup (plugin/scripts/setup.mjs) applies its labels, its
// ruleset and its read-only default token. Pendulum's App is installed on every repository of the organization, so a new
// one has it from the start. bench/README.md, Release check.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { COLUMNS, ensureLabel, graphql, optionsLiteral, repoOf, repositoryNodeId, rest, statusOptions } from "../../plugin/scripts/lib/github.mjs";
import { applyDefaultToken, applyProtection, LABELS } from "../../plugin/scripts/setup.mjs";
import { mediumBase } from "./medium.mjs";
import { renderWorkflowIn } from "./render.mjs";
import { CHECK, withEnvLine } from "./scenarios.mjs";

const run = promisify(execFile);

/** The organization every bench repository is made in, and the only one a bench repository is ever deleted from. */
export const BENCH_ORG = "clockgrove";
/** The start of every bench repository's name: `pendulum-bench-<run>-<scenario>` (benchName). */
export const BENCH_PREFIX = "pendulum-bench-";
/** The topic every bench repository carries (createBenchRepo sets it right after the create). */
export const BENCH_TOPIC = "pendulum-bench";
/**
 * The description every bench repository is created with, in the create call itself: what marks one that lost its topic
 * call (an error, or a check killed between the two calls) as a bench repository all the same.
 */
export const BENCH_DESCRIPTION = "Pendulum bench: a release-check scenario's repository; deleted once it passes";
/** GitHub's longest repository name. */
export const NAME_MAX = 100;
/** The starting tree of a bench repository: the files of its first commit, by repository path. */
export const TEMPLATE_DIR = fileURLToPath(new URL("../fresh-repo/", import.meta.url));

/**
 * The repository settings: the squash commit's title and body the PR's, as setup's protection step sets them too.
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
  squash_merge_commit_title: "PR_TITLE",
  squash_merge_commit_message: "PR_BODY",
});
/** Pendulum's App: its id, as the PENDULUM_APP_ID variable and secret carry it. */
export const APP_ID = 5487746;
/**
 * The repository variables; PENDULUM_MAX_CONCURRENT is each scenario's
 * (freshPlan). The validation command is the workflow file's (bench/fresh-repo), which alone sets it.
 */
export const VARIABLES = Object.freeze({ PENDULUM_APP_ID: String(APP_ID), PENDULUM_TIME_ZONE: "America/Los_Angeles" });
/**
 * A bench repository's PENDULUM_MAX_CONCURRENT: more than any scenario's Objectives at once (three, with a split's parts),
 * so none waits for a slot. The repository runs only its own scenario's.
 */
export const MAX_CONCURRENT = 5;
/** The organization secrets (selected visibility) a bench repository is added to. */
export const ORG_SECRETS = Object.freeze(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY", "PENDULUM_CODEX_VERCEL_AI_GATEWAY_KEY", "COPILOT_GITHUB_TOKEN", "PENDULUM_APP_ID", "PENDULUM_APP_PRIVATE_KEY"]);
/**
 * The organization's project board every bench repository is linked to, its id in PENDULUM_PROJECT (doctor wants a
 * board; Pendulum moves each Objective's card on it). Made once (benchBoard) and kept: a deleted repository's link and
 * cards go with it.
 */
export const BOARD_TITLE = "Pendulum: bench";
/** The wait GitHub documents for a secondary rate limit that names none (Retry-After absent): at least a minute. */
export const SECONDARY_WAIT_MS = 60_000;
/** How long one repository's making may take, rate-limit waits included, before its scenario fails as not started. */
export const MAKE_MINUTES = 30;

/**
 * Whether GitHub's repository `r` (as `GET repos/...` or the organization's repository list gives it) is a bench
 * repository: in BENCH_ORG, named with BENCH_PREFIX, and carrying BENCH_TOPIC or created with exactly BENCH_DESCRIPTION.
 * The only test a deletion passes.
 */
export const isBenchRepo = (r) =>
  String(r?.owner?.login ?? "").toLowerCase() === BENCH_ORG &&
  typeof r?.name === "string" &&
  r.name.startsWith(BENCH_PREFIX) &&
  ((Array.isArray(r.topics) && r.topics.includes(BENCH_TOPIC)) || r.description === BENCH_DESCRIPTION);

/**
 * This machine's bench lock: held by every bench run that makes or deletes bench repositories (a release check from its
 * start, a drill on a bench repository), so one run's start never deletes another's repositories. Its text is the
 * holder's pid and start, `{pid, at, what}`.
 */
export const LOCK_PATH = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pendulum-bench", "bench.lock");

/**
 * What to do with the bench lock as found: `holder` its parsed text (null when absent or unreadable), `alive` whether
 * its pid runs. "take" when there is none, "take over" when its holder is gone (a run killed, or the machine
 * restarted), "refuse" while it runs.
 */
export const lockVerdict = (holder, alive) => (!holder || !Number.isInteger(holder.pid) ? "take" : alive ? "refuse" : "take over");

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * Takes the bench lock (LOCK_PATH) for `what` (a line naming this run): written whole beside it, then linked to its path,
 * which fails while another holds it, so no run reads a lock half written; a dead holder's lock is
 * taken over (lockVerdict). Returns null once held (released as the process exits), or why not: the holder's pid, start
 * and run, and the lock's path.
 */
export function takeBenchLock(what, { path = LOCK_PATH, alive = pidAlive } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), what });
  const staged = `${path}.${process.pid}`;
  writeFileSync(staged, mine);
  try {
    for (let tries = 0; tries < 3; tries++) {
      try {
        linkSync(staged, path);
        process.on("exit", () => {
          try {
            if (readFileSync(path, "utf8") === mine) rmSync(path, { force: true });
          } catch {}
        });
        return null;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      let text = null;
      let holder = null;
      try {
        text = readFileSync(path, "utf8");
        holder = JSON.parse(text);
      } catch {}
      const verdict = lockVerdict(holder, holder && Number.isInteger(holder.pid) && alive(holder.pid));
      if (verdict === "refuse") return `another bench run holds this machine's bench lock: pid ${holder.pid}, since ${holder.at} (${holder.what}); wait for it to end (${path})`;
      // Gone or unreadable: removed only if it is still the text read, then taken as any other start would.
      try {
        if (text === null || readFileSync(path, "utf8") === text) rmSync(path, { force: true });
      } catch {}
    }
  } finally {
    rmSync(staged, { force: true });
  }
  return `this machine's bench lock (${path}) could not be taken`;
}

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
 * replaces (`read(path)` gives the template's text), as `{path: text}`; `variables`, PENDULUM_MAX_CONCURRENT among them
 * (MAX_CONCURRENT, or more when the scenario files more Objectives), so none of its Objectives waits for a slot; `second`, whether it has a second repository (the
 * name it plays, such as "blocker"), else null.
 */
export function freshPlan(s) {
  const f = s?.fresh ?? {};
  return {
    queue: f.queue !== false,
    settings: { ...REPO_SETTINGS, ...(f.settings ?? {}) },
    env: { ...(f.env ?? {}) },
    files: typeof f.files === "function" ? f.files : () => ({}),
    variables: { ...VARIABLES, PENDULUM_MAX_CONCURRENT: String(Math.max(MAX_CONCURRENT, (s?.bases ?? []).length)) },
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

/**
 * `fn()`, sent again after each rate limit (rateWaitMs) until `deadlineAt`; any other failure is thrown. With `signal`
 * aborted, it throws before each call.
 */
async function patient(what, fn, { deadlineAt, log, signal = null }) {
  for (;;) {
    if (signal?.aborted) throw new Error(`${what}: stopped`);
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
  if (!isBenchRepo(r)) throw new Error(`${full} is not a bench repository (${BENCH_ORG}, ${BENCH_PREFIX}*, topic ${BENCH_TOPIC} or the bench description): never deleted`);
  await patient(`delete ${full}`, () => rest(`repos/${full}`, { method: "DELETE" }), { deadlineAt: Date.now() + MAKE_MINUTES * 60_000, log });
  log(`deleted ${full}`);
  return true;
}

/**
 * The organization's bench board (BOARD_TITLE), `{id, title}`: found by its exact title, its missing Status columns
 * (COLUMNS) added with every existing option's id kept, as setup's project step adds them (github.mjs statusOptions);
 * else made with Pendulum's Status columns, as setup's project step makes a repository's.
 */
export async function benchBoard() {
  const status = `field(name: "Status") { ... on ProjectV2SingleSelectField { id options { id name color description } } }`;
  const q = `query($o: String!, $t: String!) { organization(login: $o) { id projectsV2(first: 20, query: $t) { nodes { id title closed ${status} } } } }`;
  const org = (await graphql(q, { o: BENCH_ORG, t: BOARD_TITLE })).organization;
  const update = (field, options) => graphql(`mutation($f: ID!) { updateProjectV2Field(input: {fieldId: $f, singleSelectOptions: [${optionsLiteral(options)}]}) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`, { f: field });
  const found = (org.projectsV2.nodes || []).find((p) => p.title === BOARD_TITLE && !p.closed);
  if (found) {
    const options = found.field?.options || [];
    if (found.field?.id && COLUMNS.some((c) => !options.some((o) => o.name === c))) await update(found.field.id, statusOptions(options));
    return { id: found.id, title: found.title };
  }
  const made = (await graphql(`mutation($o: ID!, $t: String!) { createProjectV2(input: {ownerId: $o, title: $t}) { projectV2 { id title } } }`, { o: org.id, t: BOARD_TITLE })).createProjectV2.projectV2;
  const field = (await graphql(`query($p: ID!) { node(id: $p) { ... on ProjectV2 { field(name: "Status") { ... on ProjectV2SingleSelectField { id } } } } }`, { p: made.id })).node.field?.id;
  if (field) await update(field, statusOptions());
  else await graphql(`mutation($p: ID!) { createProjectV2Field(input: {projectId: $p, dataType: SINGLE_SELECT, name: "Status", singleSelectOptions: [${optionsLiteral(statusOptions())}]}) { projectV2Field { ... on ProjectV2SingleSelectField { id } } } }`, { p: made.id });
  return { id: made.id, title: made.title };
}

/**
 * Makes bench repository `full` for a scenario's plan (freshPlan): created public with BENCH_DESCRIPTION, then BENCH_TOPIC
 * (sent again while GitHub answers 404 for the repository it has just made); for a second
 * repository (`bare`) nothing else. Otherwise: its settings; its first commit, the template with the plan's files and env
 * lines, PENDULUM_PROJECT the bench board's id (`board`, benchBoard), and the Pendulum workflow rendered over it by `plugin` (the commit `sha`'s own plugin/, pinned there and labelled
 * `label`, as bench/lib/render.mjs renders), pushed to main; then setup's labels, ruleset (the merge queue unless the plan
 * drops it; the required check CHECK, CI's `test` job) and read-only default token; its link to the board; its variables; its organization secrets. Every call is sent again
 * after a rate limit (patient), until MAKE_MINUTES have passed; `signal` aborted stops it before its next call.
 * `onCreated(full)` is told the moment it exists. Returns GitHub's repository.
 */
export async function createBenchRepo(full, { plan, sha, label, plugin, board = null, bare = false, log = () => {}, onCreated = () => {}, signal = null }) {
  const deadlineAt = Date.now() + MAKE_MINUTES * 60_000;
  const call = (what, fn) => patient(`${full}: ${what}`, fn, { deadlineAt, log, signal });
  const repo = repoOf(full);
  const found = () => rest(`repos/${full}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
  const made = await call("create", () => rest(`orgs/${BENCH_ORG}/repos`, { method: "POST", body: { name: repo.name, visibility: "public", description: BENCH_DESCRIPTION, has_issues: true, has_projects: false, has_wiki: false, auto_init: false }, landed: found }));
  onCreated(full);
  // GitHub can answer 404 for a repository made a moment before: the topic is sent again until it lands or the make's
  // time is up (the description already marks it).
  for (;;) {
    const sent = await call("topic", () => rest(`repos/${full}/topics`, { method: "PUT", body: { names: [BENCH_TOPIC] } }).then(() => true, (e) => (e.status === 404 ? false : Promise.reject(e))));
    if (sent) break;
    if (Date.now() > deadlineAt) throw new Error(`${full}: topic: GitHub answered 404 for ${MAKE_MINUTES} minutes`);
    await sleep(2_000);
  }
  if (bare) return made;
  await call("settings", () => rest(`repos/${full}`, { method: "PATCH", body: plan.settings }));
  const withBoard = board ? { ...plan, env: { ...plan.env, PENDULUM_PROJECT: board.id } } : plan;
  await call("first commit", () => firstCommit(full, { plan: withBoard, sha, label, plugin }));
  // The labels in one request; when GitHub refuses any of them (a default of the organization's has its name), each by
  // itself, one it has already (422) looked up as setup does.
  await call("labels", () => graphql(...labelsMutation(made.node_id))).catch(async (e) => {
    log(`${full}: labels: ${String(e.message).slice(0, 160)}; each by itself`);
    for (const [name, color, description] of LABELS)
      await call(`label ${name}`, () => rest(`repos/${full}/labels`, { method: "POST", body: { name, color, description } }).catch((x) => (x.status === 422 ? ensureLabel(repo, name, color, description, {}) : Promise.reject(x))));
  });
  await call("ruleset", () => applyProtection(repo, { ciChecks: [CHECK], queue: plan.queue }, {}));
  await call("default token", () => applyDefaultToken(repo, {}));
  if (board) {
    const node = await call("node id", () => repositoryNodeId(repo, {}));
    await call("board link", () => graphql(`mutation($p: ID!, $r: ID!) { linkProjectV2ToRepository(input: {projectId: $p, repositoryId: $r}) { repository { id } } }`, { p: board.id, r: node.id }));
  }
  for (const [name, value] of Object.entries(plan.variables)) await call(`variable ${name}`, () => rest(`repos/${full}/actions/variables`, { method: "POST", body: { name, value } }));
  for (const name of ORG_SECRETS) await grantSecret(name, made, call, deadlineAt);
  return made;
}

/** graphql's arguments that create every label of setup's LABELS on the repository with node id `id`, in one mutation. */
export function labelsMutation(id, labels = LABELS) {
  const inputs = Object.fromEntries(labels.map(([name, color, description], n) => [`l${n}`, { repositoryId: id, name, color, description }]));
  const keys = Object.keys(inputs);
  return [`mutation(${keys.map((k) => `$${k}: CreateLabelInput!`).join(", ")}) { ${keys.map((k) => `${k}: createLabel(input: $${k}) { label { name } }`).join(" ")} }`, inputs];
}

// Each organization secret's grants, one at a time: GitHub keeps a secret's repository list as one record, and two
// grants sent together can lose one.
const granting = new Map();

/**
 * Adds repository `made` to organization secret `name`'s selected repositories, after any grant of that secret still
 * under way, and reads the list until it names the repository, granting again while it does not (grantState), until
 * `deadlineAt`. `call` sends each call (createBenchRepo's: rate limits waited out, stopped by its signal).
 */
function grantSecret(name, made, call, deadlineAt) {
  const turn = (granting.get(name) ?? Promise.resolve()).catch(() => {}).then(async () => {
    for (;;) {
      await call(`secret ${name}`, () => rest(`orgs/${BENCH_ORG}/actions/secrets/${name}/repositories/${made.id}`, { method: "PUT" }));
      const listed = await call(`secret ${name}'s repositories`, () => rest(`orgs/${BENCH_ORG}/actions/secrets/${name}/repositories?per_page=100`, { paginate: true }));
      const state = grantState(listed, made.id, Date.now(), deadlineAt);
      if (state === "listed") return;
      if (state === "expired") throw new Error(`secret ${name}: its repository list never named ${made.full_name} within ${MAKE_MINUTES} minutes of granting`);
      await sleep(2_000);
    }
  });
  granting.set(name, turn);
  return turn;
}

/**
 * Where a secret's grant to repository `id` stands, from the secret's repository list as read (`listed`, paginated or
 * not): "listed" once it names the repository; else "again" before `deadlineAt`, "expired" after it.
 */
export const grantState = (listed, id, now, deadlineAt) => {
  const ids = (Array.isArray(listed) ? listed.flatMap((p) => p?.repositories ?? p) : (listed?.repositories ?? [])).map((r) => r?.id);
  if (ids.includes(id)) return "listed";
  return now > deadlineAt ? "expired" : "again";
};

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

/**
 * A first dispatcher tick on bench repository `full`, dispatched once GitHub lists its Pendulum workflow and waited for
 * to end: its dispatch job mints Pendulum's App token from the repository's secrets, so a green run says the App and the
 * secrets reach it. Returns the run ({id, html_url}); throws naming the failed steps when it ends any other way.
 */
export async function firstTick(full, { log = () => {}, deadlineAt = Date.now() + MAKE_MINUTES * 60_000, signal = null } = {}) {
  const call = (what, fn) => patient(`${full}: ${what}`, fn, { deadlineAt, log, signal });
  const until = async (what, probe) => {
    for (;;) {
      const v = await call(what, probe);
      if (v) return v;
      if (Date.now() > deadlineAt) throw new Error(`${full}: ${what}: not within ${MAKE_MINUTES} minutes`);
      await sleep(5_000);
    }
  };
  await until("the Pendulum workflow listed", () => rest(`repos/${full}/actions/workflows/pendulum.yml`).catch((e) => (e.status === 404 ? null : Promise.reject(e))));
  const answer = await call("dispatch", () => rest(`repos/${full}/actions/workflows/pendulum.yml/dispatches`, { method: "POST", body: { ref: "main", return_run_details: true } }));
  const id = answer?.workflow_run_id;
  if (!id) throw new Error(`${full}: the dispatcher tick's run id was not returned`);
  // GitHub returns the run's id before the run reads back: a 404 on that id means not yet, until the deadline.
  const r = await until("the first dispatcher tick", async () => {
    const got = await rest(`repos/${full}/actions/runs/${id}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    return got?.status === "completed" ? got : null;
  });
  if (r.conclusion === "success") return { id, html_url: r.html_url };
  const jobs = (await rest(`repos/${full}/actions/runs/${id}/jobs?per_page=100`).catch(() => null))?.jobs ?? [];
  const failed = jobs.flatMap((j) => (j.steps ?? []).filter((st) => st.conclusion === "failure").map((st) => `${j.name}: ${st.name}`));
  throw new Error(`${full}: the first dispatcher tick ended ${r.conclusion} (${failed.join("; ") || "no failed step named"}; ${r.html_url})`);
}
