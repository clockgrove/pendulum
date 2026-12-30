// The github-fails scenario (bench/lib/scenarios.mjs): the dispatcher of the commit under test, run in this process on a
// real bench repository for a few ticks while GitHub fails one chosen call. Every other answer is GitHub's own. No
// model and no stage runs: the repository's Pendulum workflow is off, so a start is only what a tick returns. The records
// a stage would have left are written by the plugin's own writers, and every write is the operator's gh login's, whose
// records Pendulum takes for its own as it does in local mode (github.mjs primeSelf reads the login from the token).
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ghLoginToken, repoOf } from "../../plugin/scripts/lib/github.mjs";
import { pluginAt, setupEnv } from "./render.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The longest a merged Objective's tidy may take to come round: past any lag of GitHub's lists seen, short of the bound. */
const TIDY_MS = 3 * 60_000;

/**
 * `send` (a fetch) with its first call `pick(method, url, body)` chooses failed with HTTP `status`: "before", the call is
 * never sent; "after", it is sent and its answer lost, once GitHub took it (one GitHub refused is GitHub's to answer).
 * `failed()`: whether that happened. It never makes a success up.
 */
export function failingOnce(send, { pick, when, status }) {
  let done = false;
  const fetch = async (url, init = {}) => {
    if (done || !pick(init.method ?? "GET", String(url), init.body ?? "")) return send(url, init);
    if (when === "after") {
      const answer = await send(url, init);
      if (!answer.ok) return answer;
    }
    done = true;
    return new Response(JSON.stringify({ message: `bench: ${status} ${when} the call` }), { status, headers: { "content-type": "application/json" } });
  };
  return { fetch, failed: () => done };
}

/** The commit under test's own dispatcher and record modules, from its plugin/ (render.mjs pluginAt). */
async function pluginModules(sha) {
  const at = await pluginAt(ROOT, sha);
  const load = (path) => import(pathToFileURL(join(at.plugin, "scripts", path)));
  const [{ dispatch }, { logTo, resolveInputs }, records, { applyExit }, { writeLedger }, { revise }] = await Promise.all(["dispatch.mjs", ...["inputs", "reconcile", "session", "handoff", "ledger"].map((m) => `lib/${m}.mjs`)].map(load));
  // This process's stdout is its verdict's.
  logTo(process.stderr);
  return { remove: at.remove, load, dispatch, resolveInputs, records, applyExit, writeLedger, revise };
}

// The release check has no private key. Use GitHub's two user ids and inject the refusal at the content gate,
// before any send. The account keys here never go on the wire. Keep the refusal out of the operator's holds.
async function appRefusal(c, load, n) {
  const [gh, { AppReader }, { contentHold, noteAccount }, { holdsDir }, { githubOrigin }, { drive }] = await Promise.all(["github", "app-reads", "content-hold", "holds", "network", "steps"].map((m) => load(`lib/${m}.mjs`)));
  const [person, bot] = await Promise.all([c.api("user"), c.api(`users/${encodeURIComponent(c.appLogin)}`)]);
  const home = process.env.HOME;
  const dir = mkdtempSync(join(tmpdir(), "pendulum-content-"));
  try {
    process.env.HOME = dir;
    const origin = githubOrigin();
    noteAccount(origin, person.login, person.id);
    noteAccount(origin, bot.login, bot.id);
    contentHold(origin, person.login).sending(Date.now());
    const file = join(holdsDir(), readdirSync(holdsDir()).find((f) => f.startsWith("github-content.")));
    const before = readFileSync(file);
    const path = `repos/${c.repo}/issues/${n}/comments`;
    const app = new AppReader({ repo: c.repo, login: () => person.login });
    const { heldUntil: held } = await drive(gh.appCreateSteps(app, n), async (step) => {
      const gate = gh.contentGate(`POST ${path}`, `${origin}/${path}`, step.login ? person.login : bot.login, false);
      await gate.enter({});
      gate.failed(gh.answerError(path, 429, new Headers(), ""), Date.now());
    }).catch((e) => e);
    return [
      ["the App keeps its refusal", !!held && contentHold(origin, bot.login).read(Date.now())?.until === held],
      ["the login's hold file is unchanged", before.equals(readFileSync(file))],
    ];
  } finally {
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The scenario's run on the kit `c`, with the plugin of commit `sha` and the repository's required check `check`. */
export async function runGithubFails(c, { sha, check }) {
  await c.api(`repos/${c.repo}/actions/workflows/pendulum.yml/disable`, { method: "PUT" });
  // As on a runner: none of this shell's settings reach the dispatcher.
  const clean = setupEnv();
  for (const k of Object.keys(process.env)) if (!(k in clean)) delete process.env[k];
  const p = await pluginModules(sha);
  const repo = repoOf(c.repo);
  const opts = { token: ghLoginToken() };
  const inputs = p.resolveInputs({ args: { repo: c.repo }, env: { PENDULUM_CI_CHECKS: check } });

  // One tick, as a new dispatcher run (its own holder) on GitHub's schedule event, which reads every Objective.
  let ticks = 0;
  const tick = async (...faults) => {
    p.records.setHolder(`actions:bench:tick-${++ticks}`);
    const real = globalThis.fetch;
    const failing = faults.map((fault) => {
      const f = failingOnce(globalThis.fetch, fault);
      globalThis.fetch = f.fetch;
      return { ...f, what: fault.what };
    });
    try {
      const r = await c.write(`tick ${ticks}`, () => p.dispatch(inputs, { ...opts, event: { name: "schedule", payload: {} } }));
      const unmade = failing.find((f) => !f.failed());
      if (unmade) throw new Error(`tick ${ticks} never made the call to fail (${unmade.what})`);
      return { ...r, started: [...r.ready, ...r.relaunch] };
    } finally {
      globalThis.fetch = real;
    }
  };

  const objective = async (title) => {
    const { number } = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title, body: `## Goal\n\nA note in notes/.\n\n## Acceptance\n\n- The note exists.\n`, labels: [inputs.objectiveLabel] } });
    c.opened.issues.add(number);
    return number;
  };
  // An Objective delivered by a stage: its ready PR, its plan ledger, its delivery's record and its state.
  const delivered = async (title) => {
    const n = await objective(title);
    const path = `notes/${n}.md`;
    const pr = await c.directPr({ branch: `pendulum/${n}`, path, edit: () => `# ${title}\n`, title, body: `Refs #${n}` });
    const { ledger, error } = p.revise(null, { items: [{ id: "note", text: "Write the note", acceptance: [], files: [path] }], drop: [], proofs: [] });
    if (error) throw new Error(`the seeded plan: ${error}`);
    await c.write("the plan ledger", () => p.writeLedger(repo, n, ledger, opts, []));
    await c.write("the delivery", () => p.records.writeExit(repo, n, { kind: "delivered", stage: "review", pr: pr.number, delivers: ["note"] }, opts));
    await c.write("the state", () => p.records.project(repo, n, "In review", opts, { board: null }));
    return { n, pr };
  };
  const lastExit = async (n) => p.records.exitsOf(await c.issueComments(n), n).records?.at(-1)?.kind ?? null;
  const stateLabels = async (n) => (await c.issue(n)).labels.filter((l) => p.records.STATE_LABELS.includes(l));
  const none = (list) => list.length === 0;

  /** Each case returns its checks, `[what must hold, whether it does]`. */
  const CASES = {
    "the App hits its content limit": async () => appRefusal(c, p.load, await objective("An issue comment held for the App")),
    // #1592: GitHub refuses the close of a merged Objective's issue, first with the issue left open, then with it closed.
    "a merged PR's issue close refused": async () => {
      const { n, pr } = await delivered("A merged note");
      await c.mergeQueued(pr);
      const close = { what: `the close of #${n}`, status: 422, pick: (method, url, body) => method === "PATCH" && url.endsWith(`/issues/${n}`) && JSON.parse(body).state === "closed" };
      const open = await tick({ ...close, when: "before" });
      const stateThen = (await c.issue(n)).state;
      const closed = await tick({ ...close, when: "after" });
      // Its tidy is the next tick's, or a later one's where GitHub's list of closed issues lags the close.
      const started = [...open.started, ...closed.started];
      await c.waitFor(`#${n} finished`, async () => {
        started.push(...(await tick()).started);
        return (await lastExit(n)) === "finished";
      }, { every: 5_000, until: Date.now() + TIDY_MS, soft: true });
      return [
        ["a refused close leaves the issue to the next tick", stateThen === "OPEN" && (await c.issue(n)).state === "CLOSED"],
        ["a refusal that finds the issue closed owes nothing", !closed.deadlines.some((d) => d.kind === "retry")],
        ["nothing starts", !started.includes(n)],
        ["no Blocked notice", (await c.blockMarks(n)) === 0],
        ["it ends finished, with no state label", (await lastExit(n)) === "finished" && none(await stateLabels(n))],
      ];
    },
    // The push check gets the network back before the heartbeat. The stage later Blocks under the recovered lease.
    "an outage Block under a live lease": async () => {
      const n = await objective("A note whose stage loses its network");
      const holder = "actions:bench:stage";
      const who = { holder, route: "actions", action: "work" };
      const { githubNow, listComments } = await p.load("lib/github.mjs");
      const { stagePush } = await p.load("lib/stage.mjs");
      // A heartbeat past expiry keeps GitHub's whole-second Date headers away from the boundary.
      const expired = githubNow() - p.records.LEASE_MS - p.records.LEASE_RENEW_MS;
      const first = await c.write("the stage's lease", () => p.records.takeLease(repo, n, who, opts, { now: () => expired }));
      const beforePush = stagePush({ repo, issue: n, token: opts, stage: who.action, progress: { lost() {} } }, { leased: who }, listComments);
      await c.write("recover the lease before pushing", beforePush);
      await c.write("the stage's Block", () => p.applyExit(repo, { issue: n, pr: null, exit: "blocked", reason: "the network went away", cause: "outage", stage: "outage", maxParts: inputs.maxParts }, { ...opts, holder }));
      const during = await tick();
      const lease = p.records.leaseOf(await c.issueComments(n), n, Date.now());
      const beat = await c.write("the paused holder's next beat", () => p.records.renewLease(repo, n, { ...who, paused: true }, opts, { now: () => lease.expires }));
      await c.write("the lease's release", () => p.records.releaseLease(repo, n, holder, opts));
      const after = await tick();
      const again = await tick();
      return [
        ["no second stage starts under the lease", !during.started.includes(n)],
        ["the stage took a fresh lease for the same stint", lease?.live === true && lease.holder === holder && lease.commentId !== first.lease.commentId && lease.since === first.lease.since],
        ["the paused holder edited that same comment after expiry", beat.comment?.id === lease.commentId],
        ["once it is released, its work starts again, once", after.started.includes(n) && !again.started.includes(n)],
      ];
    },
    "a restart": async () => {
      const { n, pr } = await delivered("A restarted note");
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--add-label", "pendulum:restart");
      const first = await tick();
      const second = await tick();
      const branch = await c.api(`repos/${c.repo}/git/ref/heads/pendulum/${n}`).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
      const { labels } = await c.issue(n);
      return [
        ["its PR is closed and its branch gone", (await c.pull(pr.number)).state === "closed" && branch === null],
        ["it restarts once and its label comes off", first.restarted.includes(n) && !second.restarted.includes(n) && !labels.includes("pendulum:restart")],
        ["its work starts once", first.started.includes(n) && !second.started.includes(n)],
        ["no Blocked notice", (await c.blockMarks(n)) === 0],
      ];
    },
    // #1606: GitHub refuses the branch's deletion, then the restart label's removal; the next tick takes the label off.
    "a restart GitHub refuses": async () => {
      const { n, pr } = await delivered("A note whose restart is refused");
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--add-label", "pendulum:restart");
      const refused = (what, end) => ({ what, status: 403, when: "before", pick: (method, url) => method === "DELETE" && decodeURIComponent(url).endsWith(end) });
      const first = await tick(refused("the branch's deletion", `/git/refs/heads/pendulum/${n}`), refused("the restart label's removal", `/issues/${n}/labels/pendulum:restart`));
      const second = await tick();
      const undone = (await c.issueComments(n)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:restart-undone:`));
      return [
        ["one Blocked notice and one record of the restart undone", (await c.blockMarks(n)) === 1 && undone.length === 1],
        ["its PR stays open and its last record is the Block", (await c.pull(pr.number)).state === "open" && (await lastExit(n)) === "blocked"],
        ["the restart label comes off", !(await c.issue(n)).labels.includes("pendulum:restart")],
        ["nothing restarts or starts", ![...first.restarted, ...second.restarted, ...first.started, ...second.started].includes(n)],
      ];
    },
    "a stop whose PR draft gets a 502": async () => {
      const { n, pr } = await delivered("A stopped note");
      await c.gh("issue", "edit", String(n), "-R", c.repo, "--add-label", "pendulum:draft");
      const first = await tick({ what: `PR #${pr.number}'s draft`, status: 502, when: "before", pick: (method, url, body) => url.endsWith("/graphql") && body.includes("convertPullRequestToDraft") });
      const drafted = (await c.pull(pr.number)).draft;
      const second = await tick();
      return [
        ["the same tick sends the draft again and it takes", drafted],
        ["its PR ends a draft, its state label off", (await c.pull(pr.number)).draft === true && none(await stateLabels(n))],
        ["nothing starts", ![...first.started, ...second.started].includes(n)],
      ];
    },
  };

  const failed = [];
  c.evidence.cases = {};
  try {
    for (const [name, run] of Object.entries(CASES)) {
      const before = new Set(c.opened.issues);
      const checks = await run().catch((e) => {
        if (c.stopped) throw e;
        return [[String(e.message).slice(0, 200), false]];
      });
      c.evidence.cases[name] = checks.map(([what, ok]) => ({ what, ok }));
      const off = checks.filter(([, ok]) => !ok).map(([what]) => what);
      c.log(`${name}: ${off.length ? `not so: ${off.join("; ")}` : "as it should be"}`);
      if (off.length) failed.push(`${name}: not so: ${off.join("; ")}`);
      // Each case starts with no other's Objective open.
      for (const n of c.opened.issues) if (!before.has(n)) await c.gh("issue", "close", String(n), "-R", c.repo);
    }
  } finally {
    p.remove();
  }
  c.evidence.usd = 0;
  const names = Object.keys(CASES);
  return failed.length ? c.fail(failed.join(" | ")) : c.pass(`${ticks} ticks on GitHub, as they should be after: ${names.join("; ")}`);
}
