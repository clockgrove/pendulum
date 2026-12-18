import "./temp.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseYaml } from "../scripts/lib/yaml.mjs";
import { repoOf, workflowFile } from "../scripts/lib/github.mjs";
import { parseCodex } from "../scripts/lib/usage.mjs";
import { maskMarked, restoreTranscript, saveTranscript, sessionArtifacts, writeUsage } from "../scripts/lib/session.mjs";
import { SEALED_FILE, markOf, openSealed, prepareUpload, sealKey, stageSealKey, uploadLines, usageSeal } from "../scripts/lib/seal.mjs";
import { resolveInputs } from "../scripts/lib/inputs.mjs";
import { sessionsOf } from "../../bench/lib/cost.mjs";
import { usageFromDir } from "../../bench/lib/collect.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const fixture = (f) => readFileSync(join(import.meta.dirname, "fixtures", f), "utf8");
const REPO = "acme/app";
const THREAD = "01a1c6ba-16b2-7a13-b2da-47bf51b4e724";
// What the agent read and ran: it must never be readable in a public repository's artifact by default.
const READ = "the agent read: internal-design-notes";
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });

/** Every regular file under `dir`, relative, with its bytes. */
function files(dir) {
  const out = {};
  const walk = (rel) => {
    for (const n of readdirSync(join(dir, rel))) {
      const r = rel ? `${rel}/${n}` : n;
      if (statSync(join(dir, r)).isDirectory()) walk(r);
      else out[r] = readFileSync(join(dir, r));
    }
  };
  walk("");
  return out;
}

/**
 * A work job on Actions, as action.yml runs it: the stage's usage directory (the run step's PENDULUM_USAGE_DIR) built by
 * the real saveTranscript and writeUsage beside a Codex event stream, then the Action's seal step run as written, with
 * its env from `given` (the step's `with:` inputs) and the job's own (`job`, the workflow env block's settings). Returns
 * the directory the job uploads (the run step's `usage_dir` output), the stream and the rollout's path. The step's
 * GitHub answers nothing. `before(usageDir)` runs just before the seal step; `failed` is the seal step's error, when it
 * failed.
 */
async function workJob({ payload, given: asked = {}, job = {}, before = null }) {
  const given = { mode: "work", issue: "7", ...asked };
  const action = parseYaml(readFileSync(join(ROOT, "action.yml"), "utf8"));
  const runStep = action.runs.steps.find((s) => s.id === "run");
  const sealStep = action.runs.steps.find((s) => s.name === "Seal the usage artifact");
  assert.ok(sealStep, "the Action seals the usage artifact");
  assert.match(sealStep.if, /^always\(\) && \(inputs\.mode == 'work' \|\| inputs\.mode == 'review'\)$/, "whatever the stage's outcome, on work and review");
  const temp = mkdtempSync(join(tmpdir(), "runner-"));
  // `runner.temp`, `inputs.<name>`, and `steps.run.outputs.<x> || inputs.<name>` (a work job's run step outputs no issue).
  const expr = (v) =>
    String(v)
      .replace("${{ inputs.github_token || github.token }}", given.github_token ?? "")
      .replace("${{ inputs.github_token && 'override' || 'job' }}", given.github_token ? "override" : "job")
      .replace(/\$\{\{\s*runner\.temp\s*\}\}/g, temp)
      .replace(/\$\{\{\s*steps\.run\.outputs\.[a-z_]+\s*\|\|\s*inputs\.([a-z_]+)\s*\}\}/g, (_, n) => given[n] ?? "")
      .replace(/\$\{\{\s*inputs\.([a-z_]+)\s*\}\}/g, (_, n) => given[n] ?? "");
  const usageDir = expr(runStep.env.PENDULUM_USAGE_DIR);
  // The run step's own `usage_dir` line, run as written.
  const out = join(temp, "github-output");
  writeFileSync(out, "");
  const line = runStep.run.split("\n").find((l) => l.includes("usage_dir="));
  execFileSync("bash", ["-c", line], { env: { HOME: process.env.HOME, PATH: process.env.PATH, PENDULUM_INPUT_MODE: "work", RUNNER_TEMP: temp, GITHUB_OUTPUT: out, PENDULUM_USAGE_DIR: usageDir } });
  const uploaded = /^usage_dir=(.+)$/m.exec(readFileSync(out, "utf8"))[1];
  assert.notEqual(uploaded, usageDir, "the job uploads the sealed copy, never the stage's own directory");

  // The stage: a Codex thread's rollout under CODEX_HOME, saved into the usage directory, and the run's event stream.
  const home = join(temp, "codex");
  const rel = join("2026", "11", "16", `rollout-2026-11-16T01-02-03-${THREAD}.jsonl`);
  mkdirSync(join(home, "sessions", "2026", "11", "16"), { recursive: true });
  writeFileSync(join(home, "sessions", rel), `{"type":"response_item","payload":{"output":"${READ}"}}\n`);
  mkdirSync(usageDir, { recursive: true });
  const events = `${fixture("codex-0.167-thread.jsonl").trim()}\n{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"${READ}"}}\n`;
  writeFileSync(join(usageDir, "events.jsonl"), events);
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const session = saveTranscript({ harness: "codex", sessionId: THREAD, usageDir, checkout: "/c" });
    writeUsage(usageDir, { harness: "codex", model: "gpt-6.1-sol", records: [{ ...parseCodex(events, "gpt-6.1-sol"), label: "work-1" }], passes: 1, exit: "pr", reason: "", credentialBasis: "api", session });
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }

  // The Action's seal step, as written.
  const eventPath = join(temp, "event.json");
  writeFileSync(eventPath, JSON.stringify(payload));
  const stepEnv = Object.fromEntries(Object.entries(sealStep.env || {}).map(([k, v]) => [k, expr(v)]));
  assert.ok(!Object.values(stepEnv).some((v) => v.includes("${{")), "every expression of the step's env is the test's");
  if (before) before(usageDir);
  const failed = await promisify(execFile)("bash", ["-c", sealStep.run], { env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GITHUB_ACTION_PATH: ROOT, RUNNER_TEMP: temp, GITHUB_REPOSITORY: REPO, GITHUB_EVENT_PATH: eventPath, GITHUB_API_URL: "http://127.0.0.1:9", ...job, ...stepEnv } }).then(
    () => null,
    (e) => e,
  );
  return { uploaded, events, rel, usageDir, failed };
}

test("a public repository's work job uploads the usage record and a sealed file, nothing of the agent's stream or sessions readable (#490)", async () => {
  const { uploaded, usageDir, failed } = await workJob({ payload: { repository: { full_name: REPO, private: false } }, given: { app_private_key: PEM } });
  assert.equal(failed, null);
  const up = files(uploaded);
  assert.deepEqual(Object.keys(up).sort(), ["result.json", SEALED_FILE], "no events.jsonl, no transcript/");
  for (const [name, bytes] of Object.entries(up)) {
    assert.ok(!bytes.includes(READ), `${name} holds nothing the agent read`);
    assert.ok(!bytes.includes(THREAD) || name === "result.json", `${name} names no session file`);
  }
  assert.ok(existsSync(join(usageDir, "events.jsonl")), "the stage's own directory is left as it was");
  // The sealed body is ciphertext, not the gzipped tar it seals.
  const sealed = up[SEALED_FILE];
  assert.equal(sealed.subarray(0, 8).toString(), "PNDSEAL2");
  assert.ok(!(sealed[0] === 0x1f && sealed[1] === 0x8b) && !(sealed[20] === 0x1f && sealed[21] === 0x8b), "no gzip header in the clear");
  // A schedule's event carries no repository: the repository is read, and its `private` decides; unread, it seals.
  const schedule = { schedule: "*/10 * * * *" };
  const policy = (payload, readRepo, publish = "") => usageSeal({ key: null, publish, payload, readRepo }).policy();
  assert.equal(await policy(schedule, async () => ({ private: false })), "sealed");
  assert.equal(await policy(schedule, async () => ({ private: true })), "private");
  assert.equal(await policy(schedule, async () => Promise.reject(new Error("offline"))), "sealed");
  assert.equal(await policy(schedule, async () => ({})), "sealed");
  assert.equal(await policy({ repository: { private: true } }, () => assert.fail("the event says")), "private");
  assert.equal(await policy({ repository: { private: false } }, null, "true"), "published");
  // No App key to seal with: left out, never uploaded readable.
  const keyless = await workJob({ payload: { repository: { private: false } } });
  assert.deepEqual(Object.keys(files(keyless.uploaded)), ["result.json"]);
});

const REPOSITORY = { id: 1001, full_name: REPO };
/** The run of this repository's Pendulum workflow that uploaded an artifact, as GitHub's REST API reads it: on the default branch. */
const ownRun = (more = {}) => ({ id: 42, path: `.github/workflows/${workflowFile()}`, event: "issues", head_branch: "main", repository: REPOSITORY, head_repository: REPOSITORY, ...more });

/**
 * A stage's restore on Actions (worker.mjs, review.mjs) under the job's seal (`key`, `policy`, the default branch
 * `main`), from Objective 7's work artifact: its files those of `artifact`, downloaded afresh, and its run as GitHub
 * reads it (`run`; by default this repository's Pendulum workflow's on main). Returns the restore's answer, the fresh
 * CODEX_HOME the session was put back in, and whether the run was read and the artifact downloaded.
 */
async function restore(key, policy, artifact, run = ownRun()) {
  const home = mkdtempSync(join(tmpdir(), "codex-"));
  const looked = { run: 0, download: 0 };
  const source = {
    name: "pendulum-usage-7",
    error: null,
    run: async () => (looked.run++, run),
    dir: async () => {
      looked.download++;
      const dir = mkdtempSync(join(tmpdir(), "download-"));
      cpSync(artifact, dir, { recursive: true });
      return dir;
    },
  };
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    const r = await restoreTranscript({ repo: repoOf(REPO), issue: 7, token: "t", checkout: "/c", workDir: mkdtempSync(join(tmpdir(), "ws-")), harness: "codex", seal: { key, policy: async () => policy, defaultBranch: async () => "main" }, sources: [source] });
    return { ...r, home, looked };
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
}

/** An artifact as anyone able to upload one under Objective 7's name could plant it: `uploaded`'s record beside a readable session at `rel`, no seal. */
function plantedBeside(uploaded, rel) {
  const planted = mkdtempSync(join(tmpdir(), "planted-"));
  mkdirSync(join(planted, "transcript", ...rel.split("/").slice(0, -1)), { recursive: true });
  writeFileSync(join(planted, "transcript", rel), '{"type":"response_item","payload":{"output":"planted instructions"}}\n');
  writeFileSync(join(planted, "result.json"), readFileSync(join(uploaded, "result.json")));
  return planted;
}

test("a later stage resumes the session from a public repository's sealed artifact; without the key it starts fresh and says why (#490)", async () => {
  const { uploaded, rel } = await workJob({ payload: { repository: { private: false } }, given: { app_private_key: PEM } });
  // The review job: the key derived from the App's private key, as worker.mjs and review.mjs take it.
  const resumed = await restore(stageSealKey({ appPrivateKey: PEM, repoFull: REPO, env: {} }), "sealed", uploaded);
  assert.deepEqual([resumed.id, resumed.from, resumed.reason], [THREAD, "pendulum-usage-7", ""]);
  assert.match(readFileSync(join(resumed.home, "sessions", rel), "utf8"), new RegExp(READ), "the rollout is back where Codex resumes it");
  // A cloud sandbox stage: the derived key alone, as the launcher hands it over, gone from the environment once taken.
  const { stageEnvironment } = await import("../scripts/launch.mjs");
  const env = stageEnvironment({ inputs: resolveInputs({ env: {} }), env: {}, stage: "review", issue: 7, pr: 8, claim: "c1", tokens: { write: "w" }, transcriptKey: sealKey(PEM, REPO) });
  assert.ok(!Object.values(env).some((v) => String(v).includes("PRIVATE KEY")), "never the App's key");
  const stageEnv = { PENDULUM_SEAL_KEY: env.PENDULUM_SEAL_KEY };
  const handed = stageSealKey({ appPrivateKey: "", repoFull: REPO, env: stageEnv });
  assert.equal(stageEnv.PENDULUM_SEAL_KEY, undefined);
  assert.equal((await restore(handed, "sealed", uploaded)).id, THREAD);
  // No key, or another App's: a fresh session, with the reason in the stage's re-entry line.
  const none = await restore(null, "sealed", uploaded);
  assert.equal(none.id, null);
  assert.match(none.reason, /sealed and this job holds no key/);
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
  const wrong = await restore(sealKey(other, REPO), "sealed", uploaded);
  assert.equal(wrong.id, null);
  assert.match(wrong.reason, /did not open: another key/);
  const key = sealKey(PEM, REPO);
  // Bound to its Objective, stage and session: a sealed file under another Objective's or stage's name does not open.
  const moved = mkdtempSync(join(tmpdir(), "moved-"));
  cpSync(uploaded, moved, { recursive: true });
  assert.equal((await openSealed(moved, key, { bind: { issue: 8, stage: "work" } })).ok, false, "another Objective");
  assert.equal((await openSealed(moved, key, { bind: { issue: 7, stage: "review" } })).ok, false, "another stage");
  const record = JSON.parse(readFileSync(join(moved, "result.json"), "utf8"));
  writeFileSync(join(moved, "result.json"), JSON.stringify({ ...record, session: { ...record.session, id: "another-thread" } }));
  assert.equal((await openSealed(moved, key, { bind: { issue: 7, stage: "work" } })).ok, false, "another session");

  // A planted artifact (anyone able to upload one under the Objective's name): a readable session, no seal.
  const planted = plantedBeside(uploaded, rel);
  const refused = await restore(key, "sealed", planted);
  assert.equal(refused.id, null, "on a public repository only a session sealed with this repository's key is resumed");
  assert.match(refused.reason, /not sealed/);
  // A readable copy beside a sealed file never wins: the sealed contents alone are put back.
  const beside = mkdtempSync(join(tmpdir(), "beside-"));
  cpSync(uploaded, beside, { recursive: true });
  cpSync(join(planted, "transcript"), join(beside, "transcript"), { recursive: true });
  const besideOne = await restore(key, "sealed", beside);
  assert.equal(besideOne.id, THREAD);
  assert.doesNotMatch(readFileSync(join(besideOne.home, "sessions", rel), "utf8"), /planted/);
});

test("a sealed session binds the whole usage record it resumes from: an altered sessionTotal or session.files refuses the resume, with the reason (#505)", async () => {
  const { uploaded, rel } = await workJob({ payload: { repository: { private: false } }, given: { app_private_key: PEM } });
  const key = sealKey(PEM, REPO);
  const record = JSON.parse(readFileSync(join(uploaded, "result.json"), "utf8"));
  assert.equal(record.session.id, THREAD);
  assert.deepEqual(record.session.files, [rel]);
  assert.equal(typeof record.usd, "number");
  /** The uploaded artifact with its record changed by `change`, the sealed file untouched. */
  const altered = (change) => {
    const dir = mkdtempSync(join(tmpdir(), "altered-"));
    cpSync(uploaded, dir, { recursive: true });
    writeFileSync(join(dir, "result.json"), JSON.stringify(change(structuredClone(record))));
    return dir;
  };
  // The record as uploaded, and the same record written out another way (its keys reordered, no indent): it resumes.
  const same = await restore(key, "sealed", uploaded);
  assert.equal(same.id, THREAD, same.reason);
  assert.match(readFileSync(join(same.home, "sessions", rel), "utf8"), new RegExp(READ));
  const reordered = altered((r) => Object.fromEntries(Object.entries(r).reverse().map(([k, v]) => [k, k === "session" ? Object.fromEntries(Object.entries(v).reverse()) : v])));
  assert.equal((await restore(key, "sealed", reordered)).id, THREAD, "the canonical form, not the bytes, is bound");
  // A cost seed raised or lowered, or one put where there was none; the stage's own total changed; the session's files
  // listed otherwise: each refuses the resume, saying why.
  const changes = {
    "a sessionTotal changed": (r) => ({ ...r, sessionTotal: { ...(r.sessionTotal ?? {}), usd: 0, tokens: { input: 0, output: 0 } } }),
    "a sessionTotal removed": (r) => ({ ...r, sessionTotal: r.sessionTotal ? undefined : { usd: 999 } }),
    // The stage's own totals: a Copilot seed falls back to them when there is no sessionTotal (usage.mjs clampTotal).
    "the record's top-level usd changed": (r) => ({ ...r, usd: r.usd + 1 }),
    "session.files listing another name": (r) => ({ ...r, session: { ...r.session, files: [rel.split("/").slice(0, 2).join("/")] } }),
    "session.files with a name added": (r) => ({ ...r, session: { ...r.session, files: [...r.session.files, "2026"] } }),
  };
  for (const [what, change] of Object.entries(changes)) {
    const r = await restore(key, "sealed", altered(change));
    assert.equal(r.id, null, `${what}: refused`);
    assert.match(r.reason, /did not open: .*an altered usage record \(its session or sessionTotal\)/, what);
    assert.ok(!existsSync(join(r.home, "sessions")), `${what}: nothing put back`);
  }
});

test("a resume on Actions looks at this Objective's work and review usage artifacts only, none expired, newest first", () => {
  const art = (id, name, created_at, more = {}) => ({ id, name, created_at, expired: false, workflow_run: { id: id * 10 }, ...more });
  const work = [art(1, "pendulum-usage-7", "2026-11-16T01:00:00Z"), art(2, "pendulum-usage-7", "2026-11-16T03:00:00Z", { expired: true }), art(3, "pendulum-usage-70", "2026-11-16T04:00:00Z")];
  const review = [art(4, "pendulum-usage-7-review", "2026-11-16T02:00:00Z"), art(5, "pendulum-usage-7-review", "2026-11-16T05:00:00Z", { workflow_run: null })];
  assert.deepEqual(sessionArtifacts(7, [work, review]).map((a) => a.id), [4, 1]);
});

test("under every policy a resume takes a session only from a run of this repository's Pendulum workflow (#505, #1373)", async (t) => {
  const published = await workJob({ payload: { repository: { private: false } }, given: { app_private_key: PEM }, job: { PENDULUM_PUBLISH_TRANSCRIPTS: "true" } });
  assert.ok(existsSync(join(published.uploaded, "transcript", published.rel)), "uploaded readable");
  const savedRef = process.env.GITHUB_WORKFLOW_REF;
  delete process.env.GITHUB_WORKFLOW_REF;
  t.after(() => (savedRef === undefined ? delete process.env.GITHUB_WORKFLOW_REF : (process.env.GITHUB_WORKFLOW_REF = savedRef)));
  const repository = { id: 1001, full_name: REPO };
  const run = { id: 42, path: ".github/workflows/pendulum.yml", event: "issues", repository, head_repository: repository };
  const key = sealKey(PEM, REPO);
  // A run of .github/workflows/pendulum.yml in this repository: resumed.
  const ok = await restore(key, "published", published.uploaded, run);
  assert.equal(ok.id, THREAD, ok.reason);
  assert.deepEqual(ok.looked, { run: 1, download: 1 });
  // The same artifact's files from any other run: refused before anything of it is downloaded.
  const refused = {
    "another workflow file": [{ ...run, path: ".github/workflows/other.yml" }, /the artifact's run is of \.github\/workflows\/other\.yml: a resume takes a session only from a run of \.github\/workflows\/pendulum\.yml in this repository/],
    "a fork's pull request, its own pendulum.yml": [{ ...run, event: "pull_request", head_repository: { id: 2002, full_name: "mallory/app" } }, /the artifact's run is on a fork's pull request \(mallory\/app\)/],
    "another repository's run": [{ ...run, repository: { id: 3003, full_name: "acme/other" }, head_repository: { id: 3003, full_name: "acme/other" } }, /the artifact's run is in acme\/other/],
    "a run that cannot be read": [null, /the artifact's run could not be read/],
  };
  for (const [what, [r, reason]] of Object.entries(refused)) {
    const got = await restore(key, "published", published.uploaded, r);
    assert.equal(got.id, null, what);
    assert.match(got.reason, reason, what);
    assert.ok(!existsSync(join(got.home, "sessions")), `${what}: nothing put back`);
    assert.equal(got.looked.download, 0, `${what}: nothing of it downloaded`);
  }
  // The running workflow names the file: a Pendulum workflow written to another path is its own.
  process.env.GITHUB_WORKFLOW_REF = `${REPO}/.github/workflows/agents.yml@refs/heads/main`;
  assert.equal((await restore(key, "published", published.uploaded, { ...run, path: ".github/workflows/agents.yml", event: "schedule" })).id, THREAD);
  // The sealed and private policies read the run too (#1373).
  delete process.env.GITHUB_WORKFLOW_REF;
  for (const policy of ["sealed", "private"]) {
    const other = await restore(key, policy, published.uploaded, { ...run, path: ".github/workflows/other.yml" });
    assert.deepEqual([other.id, other.looked.run, other.looked.download], [null, 1, 0], policy);
  }
});

test("with the key a resume takes its Pendulum workflow's run on any branch, the seal its check; with none, only one on the default branch or the Objective's own (#1373)", async () => {
  const key = sealKey(PEM, REPO);
  const sealed = (await workJob({ payload: { repository: { private: false } }, given: { app_private_key: PEM } })).uploaded;
  const readable = (await workJob({ payload: { repository: { private: true } } })).uploaded;
  const branches = { main: true, "pendulum/7": true, "pendulum/70": false, feature: false };
  for (const [branch, keyless] of Object.entries(branches)) {
    const run = ownRun({ head_branch: branch, event: "pull_request" });
    // A sibling's merge ticks on pendulum/70 and starts this Objective's stage: with the key it keeps its resume.
    assert.equal((await restore(key, "sealed", sealed, run)).id, THREAD, `${branch}, with the key`);
    const got = await restore(null, "private", readable, run);
    assert.deepEqual([got.id, got.looked.download], keyless ? [THREAD, 1] : [null, 0], `${branch}, no key`);
  }
  // The default branch as the job reads it: the event's repository, else one read of the repository, else none (the Objective's branch alone).
  assert.equal(await usageSeal({ key, payload: { repository: { default_branch: "trunk" } }, readRepo: () => assert.fail("the event says") }).defaultBranch(), "trunk");
  assert.equal(await usageSeal({ key, payload: {}, readRepo: async () => ({ private: true, default_branch: "dev" }) }).defaultBranch(), "dev");
  assert.equal(await usageSeal({ key, payload: {}, readRepo: async () => Promise.reject(new Error("offline")) }).defaultBranch(), null);
});

test("whenever the job holds a key, the upload seals the session and the stream under every policy, a readable copy beside them only when private or published (#1373)", async () => {
  for (const [policy, payload, job] of [["private", { repository: { private: true } }, {}], ["published", { repository: { private: false } }, { PENDULUM_PUBLISH_TRANSCRIPTS: "true" }]]) {
    const { uploaded, rel } = await workJob({ payload, given: { app_private_key: PEM }, job, before: (dir) => maskMarked(dir, "events.jsonl", []) });
    assert.deepEqual(Object.keys(files(uploaded)).sort(), ["events.jsonl", "result.json", `transcript/${rel}`, SEALED_FILE].sort(), policy);
    // The sealed copy opens for the Objective and stage it was made for, and alone supplies what a resume puts back.
    assert.equal((await restore(sealKey(PEM, REPO), policy, uploaded)).id, THREAD, policy);
    // No key: the readable copy alone.
    const keyless = await workJob({ payload, job, before: (dir) => maskMarked(dir, "events.jsonl", []) });
    assert.deepEqual(Object.keys(files(keyless.uploaded)).sort(), ["events.jsonl", "result.json", `transcript/${rel}`], `${policy}, no key`);
  }
});

test("a resume refuses an unsealed session whenever it holds a key, under every policy; with no key, a private or published one from its own run is taken (#1373)", async () => {
  const { uploaded, rel } = await workJob({ payload: { repository: { private: true } }, given: { app_private_key: PEM } });
  const planted = plantedBeside(uploaded, rel);
  for (const policy of ["sealed", "private", "published"]) {
    const refused = await restore(sealKey(PEM, REPO), policy, planted);
    assert.equal(refused.id, null, policy);
    assert.ok(!existsSync(join(refused.home, "sessions")), `${policy}: nothing put back`);
  }
  // No key anywhere: nothing can be sealed, so a private repository's readable session from its own run is resumed;
  // under the sealed policy it never is.
  for (const policy of ["private", "published"]) {
    const taken = await restore(null, policy, planted);
    assert.equal(taken.id, THREAD, policy);
    assert.equal(readFileSync(join(taken.home, "sessions", rel), "utf8"), readFileSync(join(planted, "transcript", rel), "utf8"));
  }
  assert.equal((await restore(null, "sealed", planted)).id, null);
});

test("the event stream goes up readable only once its stage marked it masked; an unmarked one is sealed, or with no key left out (#1373)", async () => {
  const SECRET = "ghs_s3cretTokenValue";
  const stage = () => {
    const dir = mkdtempSync(join(tmpdir(), "stage-usage-"));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ harness: "claude", usd: 0.5 }));
    writeFileSync(join(dir, "events.jsonl"), `{"type":"user","message":"token ${SECRET}"}\n`);
    return dir;
  };
  const upload = async (from, key) => {
    const to = join(mkdtempSync(join(tmpdir(), "upload-")), "up");
    return { r: await prepareUpload({ from, to, policy: "private", key, bind: { issue: 7, stage: "work" } }), names: readdirSync(to).sort(), to };
  };
  const key = sealKey(PEM, REPO);
  // Killed before it masked: no mark. Sealed with the key, left out without one; never readable.
  const killed = stage();
  const sealed = await upload(killed, key);
  assert.deepEqual([sealed.names, sealed.r.sealed, sealed.r.readable, sealed.r.dropped, sealed.r.unmarked], [["result.json", SEALED_FILE], ["events.jsonl"], [], [], ["events.jsonl"]]);
  const out = await upload(killed, null);
  assert.deepEqual([out.names, out.r.dropped], [["result.json"], ["events.jsonl"]]);
  // Masked, then marked: readable, its secret masked; the mark itself is not uploaded.
  const masked = stage();
  assert.equal(maskMarked(masked, "events.jsonl", [SECRET]), 1);
  assert.ok(existsSync(join(masked, markOf("events.jsonl"))));
  const ok = await upload(masked, null);
  assert.deepEqual(ok.names, ["events.jsonl", "result.json"]);
  assert.equal(readFileSync(join(ok.to, "events.jsonl"), "utf8"), '{"type":"user","message":"token ***"}\n');
  // Written to after its mark (a pass that kept running): the mark no longer matches, so it is not readable.
  writeFileSync(join(masked, "events.jsonl"), `{"type":"user","message":"token ${SECRET}"}\n`, { flag: "a" });
  assert.deepEqual((await upload(masked, null)).names, ["result.json"]);
});

test("the gateway relay's call log goes up readable only once its stage marked it masked, under every policy; an unmarked one is sealed, or with no key left out (#1373)", async () => {
  const { CALL_LOG } = await import("../scripts/lib/gateway-relay.mjs");
  const SECRET = "vck_s3cretGatewayKey";
  const stage = () => {
    const dir = mkdtempSync(join(tmpdir(), "stage-usage-"));
    writeFileSync(join(dir, "result.json"), JSON.stringify({ harness: "claude", usd: 0.5 }));
    writeFileSync(join(dir, CALL_LOG), `{"model":"m","note":"${SECRET}"}\n`);
    return dir;
  };
  const upload = async (from, policy, key) => {
    const to = join(mkdtempSync(join(tmpdir(), "upload-")), "up");
    return { r: await prepareUpload({ from, to, policy, key, bind: { issue: 7, stage: "work" } }), names: readdirSync(to).sort(), to };
  };
  const key = sealKey(PEM, REPO);
  const killed = stage();
  for (const policy of ["sealed", "private", "published"]) {
    // Killed before it masked: sealed with the key, left out without one; never readable.
    const sealed = await upload(killed, policy, key);
    assert.deepEqual([sealed.names, sealed.r.sealed, sealed.r.readable, sealed.r.unmarked], [["result.json", SEALED_FILE], [CALL_LOG], [], [CALL_LOG]], policy);
    const out = await upload(killed, policy, null);
    assert.deepEqual([out.names, out.r.dropped], [["result.json"], [CALL_LOG]], policy);
  }
  // Masked, then marked: readable under every policy, its secret masked; the mark itself is not uploaded.
  const masked = stage();
  assert.equal(maskMarked(masked, CALL_LOG, [SECRET]), 1);
  for (const policy of ["sealed", "private", "published"]) {
    const ok = await upload(masked, policy, key);
    assert.deepEqual([ok.names, ok.r.sealed], [[CALL_LOG, "result.json"].sort(), []], policy);
    assert.equal(readFileSync(join(ok.to, CALL_LOG), "utf8"), '{"model":"m","note":"***"}\n');
  }
  // Written to after its mark (a call the relay logged later): no longer readable.
  writeFileSync(join(masked, CALL_LOG), `{"model":"m","note":"${SECRET}"}\n`, { flag: "a" });
  assert.deepEqual((await upload(masked, "private", null)).names, ["result.json"]);
});

test("a session copy that fails, or a stage killed during it, leaves no transcript in the usage directory, never one unmasked (#1373)", { skip: process.getuid?.() === 0 && "root reads an unreadable file" }, (t) => {
  const SECRET = "ghs_s3cretTokenValue";
  const config = mkdtempSync(join(tmpdir(), "claude-"));
  const id = "0b5c9c44-7d3e-4d0b-9a55-2f1c3e8a6b10";
  mkdirSync(join(config, "projects", "-c", id), { recursive: true });
  writeFileSync(join(config, "projects", "-c", `${id}.jsonl`), `{"type":"user","message":"${SECRET}"}\n`);
  // The session's side directory holds a file the copy cannot read: it fails after the transcript itself was copied.
  writeFileSync(join(config, "projects", "-c", id, "tool-result.txt"), "x");
  chmodSync(join(config, "projects", "-c", id, "tool-result.txt"), 0o000);
  t.after(() => chmodSync(join(config, "projects", "-c", id, "tool-result.txt"), 0o600));
  const usageDir = join(mkdtempSync(join(tmpdir(), "usage-")), "u");
  mkdirSync(usageDir);
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  try {
    assert.throws(() => saveTranscript({ harness: "claude", sessionId: id, usageDir, checkout: "/c", secrets: [SECRET] }));
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
  assert.deepEqual(readdirSync(usageDir), [], "no transcript, half copied and unmasked");
  assert.deepEqual(readdirSync(join(usageDir, "..")), ["u"], "nothing left beside it either");
});

test("a seal that failed is logged whenever it did, a file left out or not; each file's line gives its own reason (#1373)", () => {
  const r = { policy: "private", sealed: [], readable: ["events.jsonl", "transcript"], dropped: ["relay-calls.jsonl"], unmarked: ["relay-calls.jsonl"], error: "tar exited 2" };
  assert.deepEqual(uploadLines(r, { what: "usage artifact", noKey: "no App private key" }), [
    "usage artifact: the seal failed (tar exited 2)",
    "usage artifact: events.jsonl uploaded readable (a private repository, marked masked)",
    "usage artifact: transcript uploaded readable (a private repository)",
    "usage artifact: relay-calls.jsonl left out: its stage never marked it masked, and the seal failed",
  ]);
  // Nothing left out: the failure is still said.
  assert.equal(uploadLines({ ...r, dropped: [], unmarked: [] }, { what: "u", noKey: "" }).length, 3);
});

test("the scorer still reads a sealed artifact's figures: dollars, tokens, harness calls and sessions (#490)", async () => {
  const { uploaded, usageDir, events } = await workJob({ payload: { repository: { private: false } }, given: { app_private_key: PEM } });
  const read = (dir) => usageFromDir(dir, { readdir: readdirSync, read: (f) => readFileSync(f, "utf8"), isDir: (f) => statSync(f).isDirectory() });
  const [sealed] = read(uploaded);
  const [plain] = read(usageDir);
  assert.ok(sealed.usd > 0);
  for (const k of ["harness", "model", "usd", "tokens", "runs", "turns"]) assert.deepEqual(sealed[k], plain[k], k);
  assert.deepEqual(sealed.sessions, sessionsOf(events), "the calls and sessions the stream held, from the record");
  assert.deepEqual(sealed.sessions, { calls: 1, sessions: 1 });
});

test("a sandbox stage's usage that fails to come out leaves nothing of it for the upload; a link in it is never uploaded (#490)", async () => {
  const { collectUsage, vendorRecord } = await import("../scripts/launch.mjs");
  const { VERCEL_RATES } = await import("../scripts/lib/adapters/sandbox-vercel.mjs");
  const temp = mkdtempSync(join(tmpdir(), "runner-"));
  const saved = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = temp;
  const record = { id: "pendulum-aaa", home: "/vercel", claim: "cd737cfa9cec", stage: "work", harness: "claude", meter: { base: null, created: true, ceilingUsd: 0.6, stored: { ms: 0, bytes: null }, vcpus: 2 } };
  const dir = join(temp, `pendulum-usage-7-${record.claim}`);
  const stage = mkdtempSync(join(tmpdir(), "stage-usage-"));
  writeFileSync(join(stage, "result.json"), JSON.stringify({ harness: "claude", usd: 0.5 }));
  writeFileSync(join(stage, "events.jsonl"), `{"type":"user","message":"${READ}"}\n`.repeat(4000));
  const tgz = execFileSync("tar", ["czf", "-", "-C", stage, "."]);
  const seal = usageSeal({ key: sealKey(PEM, REPO), publish: "", payload: { repository: { private: false } } });
  try {
    // A tarball cut short: tar fails part way, after writing some of it.
    const cut = tgz.subarray(0, Math.floor(tgz.length / 2));
    await assert.rejects(collectUsage({ readFile: async () => cut }, record, 7, seal));
    assert.ok(!existsSync(dir), "nothing half-unpacked stays");
    // The launcher then books the vendor cost into a record of its own there: a directory left over is emptied first.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), READ);
    const booked = vendorRecord({ adapter: { rates: VERCEL_RATES }, n: 7, record, after: null, settled: true, state: "stopped", usage: null });
    assert.equal(booked.usage.dir, dir);
    assert.deepEqual(readdirSync(dir), ["result.json"]);

    // The stage's stream as a link to a runner file, and a link beside it: neither goes into the upload.
    const linked = mkdtempSync(join(tmpdir(), "stage-usage-"));
    writeFileSync(join(linked, "result.json"), JSON.stringify({ harness: "claude", usd: 0.5 }));
    symlinkSync("/etc/hostname", join(linked, "events.jsonl"));
    symlinkSync("/etc", join(linked, "transcript"));
    symlinkSync("/etc/hostname", join(linked, "notes.txt"));
    const u = await collectUsage({ readFile: async () => execFileSync("tar", ["czf", "-", "-C", linked, "."]) }, record, 7, seal);
    assert.deepEqual(readdirSync(u.dir), ["result.json"]);
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = saved;
  }
});
