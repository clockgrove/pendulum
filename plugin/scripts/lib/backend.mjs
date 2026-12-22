// The three interfaces every stage runs behind: Trigger, which process takes an Objective; Sandbox, where
// Pendulum's own commands and the harness run and where a saved session comes from; Gate, how validation decides.
// Two backends implement them: `actions`, a hosted runner (the default), and `local`, a developer's box
// (lib/local.mjs). A stage asks backend() rather than testing for local mode itself, so a third backend is one
// more entry here.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { GitRefusal, NO_SRT_LINE, checkGitState, clearHarnessConfig, gitDirChanged, pinGitState, hasLocalLabel, isLocal, localSandbox, mountRoles, protectTrees, restoreCwd, srtConfined, startMarkDir } from "./local.mjs";
import { SANDBOX_START, agentUser, asAgent, exec, handed, reapAgent } from "./proc.mjs";
import { ROUTES, deniedHostsFix } from "./logic.mjs";
import { input, localRoute } from "./inputs.mjs";
import { openedStageHosts, runnerDomains } from "./local.mjs";
import { confine, refusedHosts } from "./egress.mjs";
import { fileURLToPath } from "node:url";

/** The sandbox probe's launcher (lib/probe-srt.mjs): srt's library with its violations read. */
const PROBE_SRT = fileURLToPath(new URL("./probe-srt.mjs", import.meta.url));

/** The hosts this stage's local sandboxes allow, read from PENDULUM_LOCAL_SANDBOX as-is (a notice never fails on it). */
const sandboxDomains = (env) => {
  try {
    const d = JSON.parse(env.PENDULUM_LOCAL_SANDBOX || "{}").domains;
    return Array.isArray(d) ? d : [];
  } catch {
    return [];
  }
};

// The sandboxes give /tmp no lasting space (Codex's is read-only, Copilot's is fresh for each command).
const SCRATCH_NOTE = "\n\nPut scratch files under `$TMPDIR`, not /tmp: in this sandbox /tmp may be read-only or emptied between commands.";
// A denied host is the operator's to allow (PENDULUM_LOCAL_DOMAINS, or allowed_domains on a runner): the worker names it
// rather than working around it.
const DENIED_NOTE = "\n\nThe sandbox reaches only the hosts the operator allows. If it denies a host your work cannot do without (a 403 from its proxy, or a `<sandbox_violations>` line naming the host), do not work around it: stop blocked, with each such host name in exit.json's `deniedHosts`, so the operator can allow it.";

// On Linux a sandboxed command's localhost is its own (its own network namespace): the ports of the services the
// repository's setup started are relayed to it through the sandbox's proxy (claude-runner.mjs envFileText); any other
// service on the machine stays out of reach. The card names the ports offered, and says nothing when none are.
const servicesNote = (ports = []) =>
  ports.length
    ? `\n\nThe services the repository's setup started on this machine are reachable from your commands at ${ports.map((p) => `\`localhost:${p}\``).join(", ")}. Any other service on this machine is outside your sandbox: a refused connection there is no denied host. Pendulum runs the validation commands after you exit, and a failure comes back to you with its output.`
    : "";

// A runner's Codex: its sandbox has a network namespace of its own, and no relay reaches the host's loopback from it.
const SERVICES_OUT_NOTE = "\n\nA service the repository's setup started on this machine (a database, a server) is outside your sandbox: your commands cannot reach it, and a refused connection there is no denied host. Leave the commands that need one to Pendulum's validation, which runs after you exit; a failure comes back to you with its output.";

const ACTIONS = {
  name: "actions",
  /**
   * The hosts this stage's sandboxed commands may reach (local.mjs runnerDomains): the built-in list, the workflow's
   * `allowed_domains` input and the Objective's approved host labels, never anything the checkout says.
   */
  hosts: (env = process.env) => runnerDomains(input("allowed_domains", { env }), openedStageHosts()),
  trigger: {
    /** The Action takes every Objective not routed to a local loop: none on the local route (the workflow's PENDULUM_ROUTE). */
    routes: (issue, env = process.env) => !hasLocalLabel(issue) && !localRoute(input("route", { env })),
    /**
     * The sweep's bookkeeping (stale Running, Done) covers every route's Objectives: the Action acts as its App, a
     * machine the scorer never counts as a person.
     */
    tends: () => true,
    /**
     * With a cloud sandbox (the workflow's PENDULUM_SANDBOX), the Objectives this route takes run there: its dispatcher
     * marks their launches, re-launches lost ones and clears the launch locks.
     */
    sandboxRoute: true,
    asPerson: false,
    /** A runner job steps aside from an Objective a local loop holds: labelled pendulum:local, or freshly claimed. */
  },
  sandbox: {
    /**
     * Pendulum's commands on the agent's tree (install, validation, hand-off reads and writes) run as the agent uid
     * (agent.mjs), with its own allowlisted env; before the agent exists (doctor, tests), as they are. They run
     * repository code, so they are confined (proc.mjs asAgent `confined`, #1372): no way out but Pendulum's proxy, which
     * passes this stage's hosts (egress.mjs confine).
     */
    command: (inner, env = process.env) => {
      if (!agentUser()) return [inner[0], inner.slice(1)];
      confine(ACTIONS.hosts(env));
      const [cmd, args] = asAgent(inner[0], inner.slice(1), env, [], null, { confined: true });
      return [cmd, args];
    },
    /**
     * Pendulum's git work on the agent's checkout (branch prep, Git LFS, the default branch handed over): as the agent too,
     * confined the same. A variable of git's (its GIT_ namespace) in `env` that the job did not set is Pendulum's own, so one the agent's
     * environment would leave out is an error (proc.mjs handed); one git needs there goes in `inner` (lfs.mjs agentGitCommand).
     */
    git: (inner, env = process.env) => {
      handed(Object.fromEntries(Object.entries(env).filter(([k, v]) => k.split("_")[0] === "GIT" && v !== process.env[k])));
      return ACTIONS.sandbox.command(inner, env);
    },
    /**
     * The fix line of a Block of the repository's own commands (session.mjs applyExit) when Pendulum's proxy refused
     * hosts to them in this stage (egress.mjs refusedHosts): the hosts to allow (logic.mjs deniedHostsFix), else null.
     */
    refusedFix: (env = process.env) => deniedHostsFix(refusedHosts(), runnerDomains(input("allowed_domains", { env }), openedStageHosts()), "runner", "Pendulum's proxy for the install and validation"),
    /** After an agent run, every process the agent uid left behind is killed. */
    reap: () => reapAgent(),
    /** Nothing is made before commands run side by side: no sandbox here makes a mount point per command. */
    beforeGroup: async () => {},
    /**
     * Not every agent run of a stage ends alone: the reap after a run in the main lane kills the main lane's runs (proc.mjs
     * laneReap), so the install never runs beside the reviewer here (review.mjs).
     */
    apart: false,
    /**
     * A foundation Objective's two review passes run at once (review.mjs, #906): the foundation pass in an agent lane of
     * its own (proc.mjs inLane), whose runs are reaped apart from the main lane's and whose harness state is its own (the
     * runner layouts' laneState).
     */
    lanes: true,
    /** No local sandbox settings: on a runner each harness's own sandbox comes from its runner (harness.mjs claudeRunner, codexRunner, copilotRunner). */
    harness: () => null,
    /** A hook the agent planted runs as the agent uid, as the harness itself does: nothing to clear. */
    beforeHarness: async () => null,
    pinGitState: () => {},
    /** The harness runs as the agent uid on a disposable runner: no sandbox around it. */
    outer: () => null,
    /** A later stage's session comes from the usage artifact of an earlier job. */
    sessions: "artifacts",
    /**
     * Every harness runs its commands in its own sandbox here (harness.mjs claudeRunner, codexRunner, copilotRunner):
     * the same notes as local mode's, the ports of setup's services Claude Code reaches (`services`, claude-runner.mjs
     * agentServicePorts), and for Codex and Copilot that those services are out of their commands' reach.
     */
    cardNotes: (env = process.env, harness = null, services = []) => (harness === "claude" ? SCRATCH_NOTE + DENIED_NOTE + servicesNote(services) : harness === "codex" || harness === "copilot" ? SCRATCH_NOTE + DENIED_NOTE + SERVICES_OUT_NOTE : ""),
    /** Each harness's sandbox keeps a host list here: a host one denied is allowed in the `allowed_domains` input. */
    deniedFix: (hosts, env = process.env, harness = null) => (["claude", "codex", "copilot"].includes(harness) ? deniedHostsFix(hosts, runnerDomains(input("allowed_domains", { env }), openedStageHosts()), "runner") : null),
  },
  /** CI is the gate: the head is pushed and the required checks are awaited. */
  gate: { commandsWithChecks: false },
};

const LOCAL = {
  name: "local",
  /** The hosts this stage's sandboxes allow, as serve resolved them for it (PENDULUM_LOCAL_SANDBOX `domains`). */
  hosts: (env = process.env) => sandboxDomains(env),
  trigger: {
    /** A local loop takes the Objectives labelled pendulum:local, or every one with PENDULUM_LOCAL_ALL=1 or on the local route (PENDULUM_ROUTE, #1227: the Action takes none). */
    routes: (issue, env = process.env) => env.PENDULUM_LOCAL_ALL === "1" || hasLocalLabel(issue) || localRoute(env.PENDULUM_ROUTE),
    /** A local loop acts as its developer, so its sweep touches only the Objectives it routes (#2668). */
    tends: (issue, env = process.env) => LOCAL.trigger.routes(issue, env),
    /**
     * A local loop's Objectives run on its box, whatever the workflow's PENDULUM_SANDBOX says: its dispatcher writes no
     * sandbox record, launch entry or lock, since those are the sandbox route's (#235); it reads a record only to see a
     * live lease.
     */
    sandboxRoute: false,
    /** Under the developer's login: a label change the scorer cannot tell from a person's is recorded as Pendulum's first. */
    asPerson: true,
  },
  sandbox: {
    /**
     * Pendulum's own commands run in srt with the same reach as the harness, since they run on a tree the model edited;
     * with PENDULUM_LOCAL_DB=1 validation gets a fresh Postgres inside it (plugin/bin/pendulum-db). `--` ends srt's own
     * options (srt has a -c of its own). A writable directory swapped for a symlink is refused first.
     */
    command: (inner, env, { probe = null, platform = process.platform } = {}) => {
      // Without its srt settings a local command fails closed (#1376); only this process's own `pendulum deliver`, the
      // hand-off of a run the developer made in their own session (/pendulum:pendulum-run --here, runHere), runs it as
      // it is. The opt-in is the process's, never an environment key a child could carry on.
      if (!env.PENDULUM_LOCAL_SRT) {
        if (HERE) return [inner[0], inner.slice(1)];
        throw new Error(NO_SRT_LINE);
      }
      const s = localSandbox(env);
      // srt points TMPDIR at /tmp/claude, writable in every srt sandbox on the box; the stage's own one goes back in.
      // The stage's resolved tools lead PATH (`lead`): a version manager's shim is hidden with the home (#1370).
      // macOS: git stops on a global config it may not read, so there it reads none.
      const vars = [...(env.TMPDIR ? [`TMPDIR=${env.TMPDIR}`] : []), ...(s?.lead?.length ? [`PATH=${[...s.lead, env.PATH || ""].join(":")}`] : []), ...(platform === "darwin" ? ["GIT_CONFIG_GLOBAL=/dev/null"] : [])];
      const tmp = vars.length ? ["env", ...vars] : [];
      const rest = [...tmp, ...(env.PENDULUM_LOCAL_DB === "1" && env.PENDULUM_DB_WRAP === "1" ? ["pendulum-db"] : []), ...inner];
      // The sandbox probe (lib/probe.mjs): the same settings through srt's library, its violations written to `probe`.
      if (probe) return [process.execPath, markStart([PROBE_SRT, env.PENDULUM_LOCAL_SRT, probe, "--", ...rest], env.PENDULUM_LOCAL_SRT, env, platform)];
      return ["srt", markStart(["-s", env.PENDULUM_LOCAL_SRT, "--", ...rest], env.PENDULUM_LOCAL_SRT, env, platform)];
    },
    /**
     * Pendulum's git work on the agent's checkout (branch prep, Git LFS setup, the default branch handed over as a bundle,
     * its plugin files) runs in srt too, never on the host: the whole .git there is the agent's to plant things in. This
     * profile (PENDULUM_LOCAL_SRT_GIT) may write the clone's .git/config and hooks, and reaches no network.
     */
    git: (inner, env, { platform = process.platform } = {}) => {
      if (!env.PENDULUM_LOCAL_SRT_GIT) throw new Error("local mode without its git sandbox settings (PENDULUM_LOCAL_SRT_GIT); refusing to run git on the agent's checkout unsandboxed");
      const vars = [...(env.TMPDIR ? [`TMPDIR=${env.TMPDIR}`] : []), ...(platform === "darwin" ? ["GIT_CONFIG_GLOBAL=/dev/null"] : [])];
      const tmp = vars.length ? ["env", ...vars] : [];
      return ["srt", markStart(["-s", env.PENDULUM_LOCAL_SRT_GIT, "--", ...tmp, ...inner], env.PENDULUM_LOCAL_SRT_GIT, env, platform)];
    },
    /** The harness runs its model's commands in its own sandbox (lib/local.mjs), and refuses without the settings. */
    harness: (env) => localSandbox(env),
    /**
     * Before every harness start, in the git profile: the clone's executable harness configuration back to HEAD and
     * anything untracked there removed (local.mjs clearHarnessConfig). `env` carries no secret (harness.mjs scrubbedEnv).
     * A refusal is a GitRefusal, which the stage turns into a Blocked exit with a fixed reason (worker.mjs, review.mjs).
     */
    beforeHarness: async (env, { harness = null } = {}) => {
      const s = localSandbox(env);
      if (!s?.clone) return null;
      // The .git Pendulum cloned, by the identity it pinned then (local.mjs gitPinFile), never one read from the clone now.
      const moved = gitDirChanged(s.clone, s.gitId, s.gitPin);
      if (moved) throw new GitRefusal("git-identity", moved);
      const cleared = await clearHarnessConfig(s.clone, (inner, o = {}) => exec(...LOCAL.sandbox.git(inner, env), { env, ...o }), { tmp: env.TMPDIR, srt: srtConfined(harness, env) }).catch((e) => {
        throw new GitRefusal("git-clear", e.message);
      });
      const changed = checkGitState(s.clone);
      if (changed) throw new GitRefusal("git-state", changed);
      return cleared;
    },
    /** After Pendulum's own git work on the clone (identity, helpers, Git LFS): its git state, recorded for beforeHarness. */
    pinGitState: (env) => {
      const clone = localSandbox(env)?.clone;
      if (clone) pinGitState(clone);
    },
    /** Linux: the srt settings the whole harness process runs under (local.mjs harnessOuterSettings), else null. */
    outer: (env) => env.PENDULUM_LOCAL_SRT_HARNESS || null,
    /** srt names a denied host in the command's own output; no fix line of Pendulum's. */
    refusedFix: () => null,
    /** The harness's process group is killed when it exits (proc.mjs exec `group`); nothing else is left to reap. */
    reap: async () => {},
    /**
     * Before commands start side by side in `tree` (checkout.mjs runValidation, #1133): every absent path their sandboxes
     * write-protect there and in the clone made first (local.mjs protectTrees), so no srt makes a mount point that another
     * srt's sandbox could lose as it starts. In Pendulum's git sandbox, started outside both (restoreCwd): srt's own denies
     * are relative to its working directory, and would cover the paths it makes.
     */
    beforeGroup: async (tree, env) => {
      if (!env.PENDULUM_LOCAL_SRT) return;
      const trees = [...new Set([tree, localSandbox(env)?.clone].filter(Boolean))];
      await protectTrees(trees, (inner) => exec(...LOCAL.sandbox.git(inner, env), { env, cwd: ownCwd(env, trees) }));
    },
    /** Each harness run ends alone (its own process group) and nothing is reaped after it: two may overlap (#906). */
    apart: true,
    /** A foundation Objective's two review passes run at once (#906): every run here is apart. */
    lanes: true,
    /** A later stage's session comes from the earlier stage directories beside this one on the box. */
    sessions: "stage-dirs",
    /**
     * The Blocked notice's fix when the worker stopped on hosts this sandbox denied (its exit record's `deniedHosts`):
     * allow them in PENDULUM_LOCAL_DOMAINS (logic.mjs deniedHostsFix), leaving out any the sandboxes already allow.
     */
    deniedFix: (hosts, env = process.env) => deniedHostsFix(hosts, sandboxDomains(env)),
    cardNotes: (env = process.env) =>
      SCRATCH_NOTE +
      DENIED_NOTE +
      "\n\nIf your work adds or changes files that `.gitattributes` routes through Git LFS, commit them and stop: this sandbox cannot reach Git LFS storage, so a push carrying new media fails here. Pendulum uploads the media and pushes the branch after you exit; do not retry the push, and never use `--no-verify`." +
      // The sandbox cannot reach the box's Postgres, so tests that need one run through pendulum-db.
      (env.PENDULUM_LOCAL_DB === "1" ? "\n\nThis run is on a developer's box in a sandbox with no route to any outside database. Run every command that needs Postgres through `pendulum-db`, for example `pendulum-db npm run test:db`: it starts a fresh, empty Postgres for that one command, runs the repository's database init, sets DATABASE_URL and the PG* variables, and removes the database afterwards." : ""),
  },
  /**
   * The heavy suites run on the box, not in CI: the commands run (sandboxed) as well as the required checks, on the
   * pushed head while CI runs on it (session.mjs validationLoop, #907).
   */
  gate: { commandsWithChecks: true },
};

// Whether this process delivers a --here run (local.mjs deliverOn): its validation runs unsandboxed, as the session did.
let HERE = false;
/** Mark this process as a --here delivery (`on`), or not. */
export const runHere = (on = true) => {
  HERE = on === true;
};

export const BACKENDS = { actions: ACTIONS, local: LOCAL };

/**
 * An srt launch's `args`, its start marked (proc.mjs SANDBOX_START) on Linux: the FIFO in a `starts` directory beside the
 * srt settings `settings`, a directory no sandbox may write; the command the sandbox runs follows `--`; its mounts by
 * role from the stage's `env` (local.mjs mountRoles). Linux only (`platform`): the race that leaves a sandbox unstarted
 * is bubblewrap's, and macOS's Seatbelt profile lets no command write the FIFO, so there every failure is the command's own.
 * The harness's own launch in its outer sandbox, and a decision call's, are marked the same way (harness.mjs).
 */
export function markStart(args, settings, env, platform = process.platform) {
  // Not enumerable: the launch's words compare and print as they are.
  if (platform === "linux") Object.defineProperty(args, SANDBOX_START, { value: { dir: startMarkDir(settings), at: args.indexOf("--") + 1, mounts: () => mountRoles(env) } });
  return args;
}

/**
 * Where the git sandbox that makes the protected paths (beforeGroup) starts: srt's own denies are relative to its working
 * directory, and its scan reads every file below it. An empty directory beside the srt settings, which no sandbox may
 * write and which holds no tree; else one restoreCwd finds.
 */
function ownCwd(env, trees) {
  const dir = join(dirname(env.PENDULUM_LOCAL_SRT_GIT || env.PENDULUM_LOCAL_SRT), "cwd");
  if (!trees.some((t) => dir === t || dir.startsWith(`${t}/`) || t.startsWith(`${dir}/`))) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    } catch {
      // not made: restoreCwd's
    }
  }
  return restoreCwd(trees, env);
}

/**
 * The backend this process runs as: local when PENDULUM_LOCAL=1 (local.mjs sets it), else the Action's runner. Local
 * sandbox settings without the flag still mean local: a stage never falls back to a runner's skipped permissions.
 */
export const backend = (env = process.env) => (isLocal(env) || env.PENDULUM_LOCAL_SANDBOX || env.PENDULUM_LOCAL_SRT ? LOCAL : ACTIONS);

/**
 * Whether this stage records its dollars in its progress comment (logic.mjs spendMarker), where the dispatcher's daily
 * sum, the finish card and max_objective_usd read them: every stage on every route (#517). A local run uploads no usage
 * artifact; an Actions or cloud sandbox stage's artifact is uploaded only when the stage ends, marked `spendInProgress`
 * so it is not counted twice, and read only for a stage whose comment has no spend line (finish-card.mjs
 * objectiveRecords).
 */
export const spendInProgress = () => true;

/**
 * The route the stage `env` describes runs on, one of logic.mjs ROUTES, as its usage record and spend line record it
 * (#570): `local` (local mode's backend, whatever else is set), `sandbox` (a cloud sandbox stage: stage.mjs sets
 * PENDULUM_STAGE_SANDBOX beside GITHUB_ACTIONS) or `actions` (a GitHub Actions job); null when it names none.
 */
export const stageRoute = (env) => {
  const route = backend(env).name === "local" ? "local" : env.PENDULUM_STAGE_SANDBOX === "1" ? "sandbox" : env.GITHUB_ACTIONS === "true" ? "actions" : null;
  return ROUTES.includes(route) ? route : null;
};
