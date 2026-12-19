// Hand-overs finish (#1102, #1104, #1105): a hand-over is validated with its change applied before Pendulum posts it,
// one left owed stays visible (`pendulum status`, the finish card, `pendulum wait`) with where it stands on the default
// branch's head, and `pendulum handover --push` waits for the Objective's PR it depends on. GitHub's data as plain
// values; git's own answers from temporary repositories.
import "./temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../scripts/lib/proc.mjs";
import { POINTER_HEAD, lfsVersion } from "../scripts/lib/lfs.mjs";
import { checkHandover } from "../scripts/lib/outbox.mjs";
import { handoverFollow, handoverSettings } from "../scripts/lib/checkout.mjs";
import { commandSources } from "../scripts/lib/inputs.mjs";
import { handoverLine, handoverMarker, handoverText } from "../scripts/lib/handover.mjs";
import { handoverOrder, owedOf, standingObjects, standingQuery, standingRun } from "../scripts/lib/owed.mjs";
import { statusReads } from "../scripts/lib/status.mjs";
import { handoverLine as waitLine, waitSteps } from "../scripts/lib/wait.mjs";
import { HANDOVER_HELD, handoverChecker, heldRefusal } from "../scripts/lib/handoff.mjs";
import { hereValidates, localCommandSources, ontoCarried } from "../scripts/local.mjs";
import { HANDOVER_RED, awaitedEnd, awaitedWay, handoverAwaited, validateHandover, validationLoop, workValidation } from "../scripts/lib/session.mjs";
import { decideExit, setSelf } from "../scripts/lib/logic.mjs";
import { proofFacts, proofWays } from "../scripts/lib/proofs.mjs";
import { driveWith } from "./fixtures/report-read.mjs";
import { stepsOf } from "./fixtures/steps.mjs";
import { cardSteps, written } from "./fixtures/finish-steps.mjs";
import * as F from "./fixtures/finish-ends.mjs";

const quiet = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const env = { ...process.env, ...quiet };
const sh = (cwd, ...a) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", env }).trim();
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const A = ".github/workflows/a.yml";
const B = ".github/workflows/b.yml";

/** A repository whose main has two workflows (v1 each), and Pendulum's hand-over of both to v2 (checkHandover's patch). */
async function handedOver() {
  const dir = mkdtempSync(join(tmpdir(), "owed-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  const put = (f, text) => writeFileSync(join(dir, f), text);
  const commit = (m) => (sh(dir, "add", "-A"), sh(dir, "commit", "-q", "-m", m), sh(dir, "rev-parse", "HEAD"));
  put(A, "name: a\non: push\n");
  put(B, "name: b\non: push\n");
  const base = commit("base");
  put(A, "name: a\non: [push, pull_request]\n");
  put(B, "name: b\non: [push, pull_request]\n");
  const raw = execFileSync("git", ["-C", dir, "diff", "--full-index", "HEAD"], { encoding: "utf8", env });
  sh(dir, "checkout", "-q", "--", ".");
  const git = (args, o = {}) => exec("git", ["-C", dir, ...args], { env, ...o });
  const checked = await checkHandover(git, { patch: raw, tree: base, index: join(dir, ".git", "check.index"), against: "main", protectedList: [".github/"] });
  assert.ok(checked.ok, checked.problem);
  return { dir, put, commit, base, patch: checked.patch };
}

/** GitHub's GraphQL answer to standingQuery `q` at commit `head` of `dir`, as plain values read from git. */
function graphqlAt(dir, q, head) {
  const typeOf = (expr) => {
    try {
      return execFileSync("git", ["-C", dir, "cat-file", "-t", expr], { encoding: "utf8", env, stdio: ["pipe", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const blob = (id) => ({ __typename: "Blob", oid: id, text: execFileSync("git", ["-C", dir, "cat-file", "blob", id], { encoding: "utf8", env }), isBinary: false, isTruncated: false });
  const repository = {};
  q.pre.forEach((p, i) => {
    const t = typeOf(`${head}:${p.path}`);
    repository[`f${i}`] = t === "blob" ? blob(sh(dir, "rev-parse", `${head}:${p.path}`)) : t === "tree" ? { __typename: "Tree" } : null;
  });
  q.dirs.forEach((d, j) => {
    const t = typeOf(`${head}:${d}`);
    if (t !== "tree") return void (repository[`d${j}`] = t === "blob" ? { __typename: "Blob" } : null);
    const entries = sh(dir, "ls-tree", `${head}:${d}`).split("\n").map((l) => {
      const [meta, name] = l.split("\t");
      const [mode, type, oid] = meta.split(" ");
      return { name, mode: parseInt(mode, 8), type, oid };
    });
    repository[`d${j}`] = { __typename: "Tree", entries };
  });
  q.ids.forEach((id, k) => (repository[`o${k}`] = blob(id)));
  return { repository };
}

/** Where Pendulum's hand-over `patch` stands at `head` of `dir`, read as owed.mjs reads it from GitHub's objects. */
async function standingAt(dir, patch, head, tamper = (d) => d) {
  const q = standingQuery(REPO, head, patch);
  return standingRun({ patch, ...standingObjects(tamper(graphqlAt(dir, q, head)), q) });
}

test("#1104: `pendulum handover --push` opens the hand-over's own PR only once the Objective's PR has merged; while that PR is open it goes onto its branch (#1451)", () => {
  const line = (n) => `${handoverLine({ issue: n, url: `https://github.com/acme/app/issues/${n}#c1`, files: [A] })}\n\nbody`;
  const pr = (more) => ({ number: 40, state: "open", merged_at: null, created_at: "2026-12-12T10:00:00Z", body: line(7), ...more });
  // Open: onto the PR's branch. Closed unmerged: no push, the PR named.
  assert.deepEqual(handoverOrder([pr()], 7), { push: true, pr: 40, onto: "pendulum/7" });
  assert.deepEqual([handoverOrder([pr({ state: "closed" })], 7).push, handoverOrder([pr({ state: "closed" })], 7).pr], [false, 40]);
  // Merged: it pushes, and the PR's body names the PR it applied after.
  assert.deepEqual(handoverOrder([pr({ state: "closed", merged_at: "2026-12-12T13:40:00Z" })], 7), { push: true, pr: 40, mergedAt: "2026-12-12T13:40:00Z" });
  // An open PR whose body does not carry the line yet is still the one it goes with.
  assert.deepEqual(handoverOrder([pr({ body: "no line yet" })], 7), { push: true, pr: 40, onto: "pendulum/7" });
  // No PR (the hand-over is the whole change), a closed one never carrying it, or one closed unmerged before the
  // hand-over was written again (a restart's new run): it pushes, as before.
  assert.deepEqual(handoverOrder([], 7), { push: true, pr: null });
  assert.deepEqual(handoverOrder([pr({ body: "no line", state: "closed" })], 7), { push: true, pr: null });
  assert.deepEqual(handoverOrder([pr({ state: "closed", closed_at: "2026-12-12T10:30:00Z" })], 7, "2026-12-12T11:55:30Z"), { push: true, pr: null });
});

test("#1455: a red required check whose workflow file the Objective's hand-over changes ends the stage on the hand-over once a fix pass commits nothing, as its Question when the pass asked one; the plan-time Question offers the hand-over, not a required check", () => {
  const file = ".github/workflows/ci.yml";
  const workflows = [{ check: "checks", file }, { check: "lint", file: ".github/workflows/lint.yml" }];
  const awaits = handoverAwaited({ workflows, owed: [file], posted: [file] });
  // Only a check whose workflow file the hand-over changes, as the stage holds it and as Pendulum's comment carries it.
  assert.deepEqual([awaits, handoverAwaited({ workflows, owed: [file], posted: [] }), handoverAwaited({ workflows, owed: [], posted: [file] })], [[workflows[0]], [], []]);
  const head = "9".repeat(40);
  const red = { issue: 7, awaits, sha: head, before: head };
  // The pass committed nothing: the loop returns this end at once, before any rerun or fresh worker pass, and the stage
  // Blocks on it with the hand-over's commands as the way on.
  const end = awaitedEnd({ ...red, after: head });
  const exit = decideExit({ harness: { ok: true }, pr: { exists: true, draft: false, body: "" }, commits: 1, validation: { passes: 1, green: false, ...end } });
  assert.deepEqual([Object.keys(end), exit.exit, exit.cause, exit.reason === end.unchanged.reason, exit.reason.includes(awaitedWay(7))], [["unchanged"], "blocked", "work", true, true]);
  // Its `question` exit record, written by this pass, is honoured; one left from before it is not.
  const asks = JSON.stringify({ exit: "question", reason: "the checks wait for the hand-over", questions: ["push the hand-over?"] });
  assert.deepEqual([awaitedEnd({ ...red, after: head, exitNow: asks }).question, awaitedEnd({ ...red, after: head, exitBefore: asks, exitNow: asks }).question], [true, undefined]);
  // A pass that committed is validated as any other, and a red no hand-over reaches keeps the loop's own path.
  assert.deepEqual([awaitedEnd({ ...red, after: "8".repeat(40) }), awaitedEnd({ ...red, awaits: [], after: head })], [null, null]);
  const facts = proofFacts({ validation: ["npm test"], ciChecks: ["checks"], withChecks: true });
  const unrun = (needs) => ({ entry: "1", text: "x", why: "unrun", proof: { entry: "1", by: "unrun", command: "npm run e2e", needs } });
  assert.deepEqual([proofWays([unrun("protected-path")], facts), proofWays([unrun("unreachable")], facts)], [{ check: false, handover: true }, { check: true, handover: false }]);
});

test("#1456: a hand-over pushed onto the open PR's branch is carried while the PR's reported head still lags the push; a closed PR, or a branch moved to a commit without it, is not", () => {
  const [parent, commit, other] = ["a", "b", "c"].map((c) => c.repeat(40));
  const lagging = { state: "open", head: { sha: parent } };
  assert.deepEqual(
    [ontoCarried({ pr: lagging, commit, head: commit }), ontoCarried({ pr: lagging, commit, head: other, behind: 0 }), ontoCarried({ pr: { ...lagging, state: "closed" }, commit, head: commit }), ontoCarried({ pr: lagging, commit, head: other, behind: 1 })],
    [true, true, false, false],
  );
});

test("#1102: where an owed hand-over stands on the default branch's head is an exact check of GitHub's objects: applies, applied, or stale naming the files that conflict", async () => {
  const h = await handedOver();
  // The head as the hand-over was made on: it applies, both files still to change.
  assert.deepEqual(await standingAt(h.dir, h.patch, h.base), { kind: "applies", landed: [], pending: [A, B], conflicts: [] });
  // One file landed another way, the other changed differently since: stale, the conflict named, the landed one apart.
  h.put(A, "name: a\non: [push, pull_request]\n");
  h.put(B, "name: b\non: workflow_dispatch\n");
  const drifted = h.commit("drift");
  assert.deepEqual(await standingAt(h.dir, h.patch, drifted), { kind: "stale", landed: [A], pending: [], conflicts: [B] });
  // Every change on the head already: applied, so nothing is owed whatever the label says.
  h.put(B, "name: b\non: [push, pull_request]\n");
  const landed = h.commit("landed");
  assert.deepEqual(await standingAt(h.dir, h.patch, landed), { kind: "applied", landed: [A, B], pending: [], conflicts: [] });
  assert.equal(owedOf({ issue: { number: 7 }, comment: { patch: h.patch, at: "2026-12-12T11:55:30Z" }, standing: { kind: "applied" } }), null);
  // A path on the files' way that the head holds as a file: nothing can be laid there, so both conflict.
  sh(h.dir, "checkout", "-q", "-b", "blocked", h.base);
  sh(h.dir, "rm", "-q", "-r", ".github/workflows");
  mkdirSync(join(h.dir, ".github"), { recursive: true });
  h.put(".github/workflows", "not a directory\n");
  const blocked = h.commit("blocked");
  assert.deepEqual(await standingAt(h.dir, h.patch, blocked), { kind: "stale", landed: [], pending: [], conflicts: [A, B] });
  // So does a file the hand-over creates there.
  sh(h.dir, "checkout", "-q", "--detach", h.base);
  const C = ".github/workflows/c.yml";
  h.put(C, "name: c\n");
  sh(h.dir, "add", "-N", C);
  const raw = execFileSync("git", ["-C", h.dir, "diff", "--full-index", "HEAD"], { encoding: "utf8", env });
  sh(h.dir, "rm", "-q", "-f", "--cached", C);
  const git = (args, o = {}) => exec("git", ["-C", h.dir, ...args], { env, ...o });
  const created = await checkHandover(git, { patch: raw, tree: h.base, index: join(h.dir, ".git", "check2.index"), against: "main", protectedList: [".github/"] });
  assert.deepEqual(await standingAt(h.dir, created.patch, blocked), { kind: "stale", landed: [], pending: [], conflicts: [C] });
  // A blob text that does not hash to its id is not checked: unknown.
  const lied = await standingAt(h.dir, h.patch, h.base, (d) => (d.repository.f0.text = "name: a\non: pull_request\n", d));
  assert.equal(lied.kind, "unknown");
  // A submodule on the way, as GitHub reads one: nothing at its path or under it, a commit in its parent's listing.
  const q = standingQuery(REPO, h.base, created.patch);
  const sub = { repository: Object.fromEntries(q.dirs.map((d, j) => [`d${j}`, d === ".github" ? { __typename: "Tree", entries: [{ name: "workflows", mode: 0o160000, type: "commit", oid: "b".repeat(40) }] } : null])) };
  assert.deepEqual(await standingRun({ patch: created.patch, ...standingObjects(sub, q) }), { kind: "stale", landed: [], pending: [], conflicts: [C] });
});

test("#1102: a hand-over landed by hand stays applied when the default branch changes that file again elsewhere", async () => {
  const dir = mkdtempSync(join(tmpdir(), "owed-landed-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  const put = (lines) => writeFileSync(join(dir, A), `${lines.join("\n")}\n`);
  const commit = () => (sh(dir, "add", "-A"), sh(dir, "commit", "-q", "-m", "c"), sh(dir, "rev-parse", "HEAD"));
  const lines = Array.from({ length: 20 }, (_, i) => `l${i}: x`);
  put(lines);
  const base = commit();
  const changed = ["l0: changed", ...lines.slice(1)];
  put(changed);
  const raw = execFileSync("git", ["-C", dir, "diff", "--full-index", "HEAD"], { encoding: "utf8", env });
  const git = (args, o = {}) => exec("git", ["-C", dir, ...args], { env, ...o });
  const checked = await checkHandover(git, { patch: raw, tree: base, index: join(dir, ".git", "c.index"), against: "main", protectedList: [".github/"] });
  // Landed, then another line of the file edited on the default branch.
  put([...changed.slice(0, 19), "l19: other"]);
  assert.deepEqual(await standingAt(dir, checked.patch, commit()), { kind: "applied", landed: [A], pending: [], conflicts: [] });
});

test("#1102: a closed Objective whose hand-over is still owed stays in `pendulum status`, with its files, command, since and standing; a hand-over PR merged after it takes it off", async () => {
  const h = await handedOver();
  const ME = { login: "pendulum-dev", type: "User" };
  const url = "https://github.com/acme/app/issues/20#issuecomment-1";
  const comment = { issue_url: "https://api.github.com/repos/acme/app/issues/20", user: ME, html_url: url, created_at: "2026-12-12T11:55:30Z", updated_at: "2026-12-12T11:55:30Z", body: `${handoverMarker(20)}\n${handoverText({ issue: 20, pr: 21, patch: h.patch })}` };
  const objectivePr = { number: 21, state: "closed", created_at: "2026-12-12T11:00:00Z", merged_at: "2026-12-12T13:28:58Z", head: { ref: "pendulum/20", repo: { id: 1 } }, base: { repo: { id: 1 } }, body: `${handoverLine({ issue: 20, url, files: [A, B] })}\n\nwork` };
  const w = {
    issues: [{ number: 20, title: "Upload the evidence", state: "closed", html_url: "https://github.com/acme/app/issues/20", labels: [{ name: "pendulum:objective" }, { name: "pendulum:handover" }], assignees: [] }],
    comments: [comment],
    pulls: [objectivePr],
    graphql: (step) => (step.variables.f0 === undefined ? { repository: { defaultBranchRef: { name: "main", target: { oid: h.base } } } } : graphqlAt(h.dir, standingQuery(REPO, h.base, h.patch), h.base)),
    standing: (step) => standingRun(step),
  };
  const read = async () => {
    try {
      return (await driveWith(w, statusReads(REPO), { login: ME.login })).value;
    } finally {
      setSelf(null);
    }
  };
  const v = await read();
  assert.equal(v.handoversRead, true);
  assert.deepEqual(v.handovers.map((o) => [o.number, o.state, o.files, o.command, o.pr, o.waitsFor, o.since, o.standing.kind]), [[20, "closed", [A, B], "pendulum handover 20", 21, null, "2026-12-12T13:28:58Z", "applies"]]);
  // `pendulum handover 20 --push` opened its PR and it merged: no longer owed.
  w.pulls.push({ number: 30, state: "closed", created_at: "2026-12-12T20:00:00Z", merged_at: "2026-12-12T20:05:00Z", head: { ref: "pendulum-handover/20", repo: { id: 1 } }, base: { repo: { id: 1 } }, body: "Refs #20" });
  assert.deepEqual((await read()).handovers, []);
});

test("#1102: `pendulum wait` tells a hand-over once, when it starts waiting: not while the Objective's PR is open, then at its merge", async () => {
  const label = { name: "pendulum:handover" };
  const issue = (labels) => ({ number: 5, title: "Objective 5", html_url: "https://github.com/acme/app/issues/5", labels });
  const events = [{ id: 101, event: "labeled", label, created_at: "2026-12-12T11:55:31Z", issue: issue([{ name: "pendulum:objective" }, label]) }];
  let merged = null;
  const prs = () => [{ number: 9, state: merged ? "closed" : "open", merged_at: merged, created_at: "2026-12-12T11:00:00Z", body: handoverLine({ issue: 5, url: "u", files: [A] }) }];
  // owed.mjs's read of the issue, from the same facts: its comment, its PRs, and where it stands.
  const owed = () => owedOf({ issue: { number: 5, state: merged ? "closed" : "open" }, comment: { url: "u", at: "2026-12-12T11:55:30Z", patch: `diff --git a/${A} b/${A}\n` }, pulls: prs(), standing: { kind: "applies", landed: [], pending: [A], conflicts: [] } });
  const lines = [];
  let t = Date.parse("2026-12-12T12:00:00Z");
  const run = waitSteps("acme/app", {
    kinds: ["handover"],
    since: { id: 100, drained: null, seen: [100] },
    emit: (l) => lines.push(l),
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      merged = "2026-12-12T13:28:58Z";
      events.push({ id: 102, event: "closed", created_at: merged, issue: { ...issue([{ name: "pendulum:objective" }, label]), state: "closed" } });
    },
  });
  // Pendulum's comment without a patch yet (the plan's notice): nothing to apply, so no line.
  assert.equal(waitLine(owedOf({ issue: { number: 5 }, comment: { url: "u", at: "2026-12-12T11:00:00Z", patch: null } }), events[0]), null);
  const answer = (step) => (step.read === "events" ? [...events].sort((a, b) => b.id - a.id) : step.read === "pulls" ? prs() : step.read === "handover" ? owed() : null);
  const { value, error } = await stepsOf(run, answer);
  assert.equal(error, undefined, error?.stack);
  assert.equal(value.code, 0);
  assert.deepEqual(lines.map((l) => [l.event, l.issue, l.pr, l.files, l.standing, l.since]), [["handover", 5, 9, [A], "applies", "2026-12-12T13:28:58Z"]]);
});

test("#1102: the merged card of an Objective whose hand-over is owed names it as the next step and mentions the notify person once; one without the label reads nothing more", async () => {
  const o = F.blockedEnd();
  const n = o.issue.number;
  const patch = `diff --git a/${A} b/${A}\nindex ${"1".repeat(40)}..${"2".repeat(40)} 100644\n--- a/${A}\n+++ b/${A}\n@@ -1 +1 @@\n-on: push\n+on: pull_request\n`;
  const url = `https://github.com/acme/app/issues/${n}#c9`;
  const pr = { number: 157, user: { login: F.SELF, type: "Bot" }, created_at: "2026-11-17T20:19:00Z", html_url: "https://github.com/acme/app/pull/157", head: { sha: "d".repeat(40), ref: `pendulum/${n}` }, commits: 2, additions: 40, deletions: 3, changed_files: 2, merged_at: "2026-11-17T22:00:00Z", draft: false, state: "closed", body: `${handoverLine({ issue: n, url, files: [A] })}\n\nwork` };
  const handoverComment = { id: 77, user: { login: F.SELF, type: "Bot" }, html_url: url, created_at: "2026-11-17T20:30:00Z", updated_at: "2026-11-17T20:30:00Z", body: `${handoverMarker(n)}\n${handoverText({ issue: n, pr: 157, patch })}` };
  const owedAnswers = (s) => (s.owed === "head" ? { repository: { defaultBranchRef: { name: "main", target: { oid: "e".repeat(40) } } } } : s.owed === "pulls" ? (s.head === `pendulum/${n}` ? [pr] : []) : s.owed === "standing" ? { kind: "applies", landed: [], pending: [A], conflicts: [] } : {});
  const card = async (labels) => {
    setSelf(F.SELF);
    try {
      const issue = { ...o.issue, state: "closed", closed_at: "2026-11-17T22:00:02Z", labels };
      return await cardSteps(issue, { branch: [pr], pulls: { 157: { pr, timeline: [], reviews: [], reviewComments: [] } }, comments: [...o.comments, handoverComment], timeline: o.timeline, owed: owedAnswers }, { prBody: false, notify: "dana" });
    } finally {
      setSelf(null);
    }
  };
  const owed = await card([{ name: "pendulum:objective" }, { name: "pendulum:handover" }]);
  assert.equal(owed.result, "posted");
  assert.equal(written(owed.steps).split("@dana").length - 1, 1, "the notify person, once");
  assert.ok(owed.steps.some((s) => s.owed === "standing"), "where it stands was read");
  // Without the hand-over label: no owed read, no mention.
  const none = await card([{ name: "pendulum:objective" }]);
  assert.deepEqual([none.steps.some((s) => s.owed), written(none.steps).split("@dana").length - 1], [false, 0]);
});

test("#1105: a hand-over is validated with its change applied in a scratch clone of the head, removed after; its red goes to a fix pass in the same stage, and the checkout never holds it", async () => {
  const root = mkdtempSync(join(tmpdir(), "handover-leg-"));
  const work = join(root, "work");
  const skill = ".agents/skills/tutor/SKILL.md";
  execFileSync("git", ["init", "-q", "-b", "main", work], { env });
  mkdirSync(join(work, ".agents", "skills", "tutor"), { recursive: true });
  writeFileSync(join(work, skill), "one two three\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  const head = sh(work, "rev-parse", "HEAD");
  // The hand-over, as $PENDULUM_HANDOVER holds it: over the repository's word budget at first.
  const handed = join(root, "handover");
  mkdirSync(handed);
  writeFileSync(join(handed, "SKILL.md"), "one two three four five six seven\n");
  const recorded = [];
  const leg = {
    toValidate: async () => {
      const text = readFileSync(join(handed, "SKILL.md"), "utf8");
      return { text, patch: text, files: [skill], kept: { [skill]: { mode: "100644", bytes: Buffer.from(text) } } };
    },
    record: (text, fields) => recorded.push([text, fields]),
  };
  // A fake Copilot: its fix pass shortens the hand-over and commits nothing; its prompt is kept.
  mkdirSync(join(root, "bin"));
  const prompts = join(root, "prompts");
  writeFileSync(join(root, "bin", "copilot"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(prompts)}, JSON.stringify(fs.readFileSync(0, "utf8")) + "\\n");
fs.writeFileSync(${JSON.stringify(join(handed, "SKILL.md"))}, "one two\\n");
console.log(JSON.stringify({ type: "assistant.turn_end", data: {} }));
console.log(JSON.stringify({ type: "result", sessionId: "s1", exitCode: 0, usage: { premiumRequests: 1 } }));
`, { mode: 0o755 });
  const budget = `test "$(wc -w < ${skill})" -le 5`;
  const stageEnv = { HOME: process.env.HOME, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: mkdtempSync(join(root, "tmp-")), ...quiet };
  const path = process.env.PATH;
  process.env.PATH = stageEnv.PATH;
  let result;
  try {
    result = await validationLoop({ checkout: work, commands: [budget], harness: "copilot", model: "claude-sonnet-5", maxUsd: 25, session: { id: null, canResume: false }, taskCard: "card", env: stageEnv, deadlineAt: Date.now() + 120_000, eventsFile: join(root, "events.jsonl"), handoverLeg: leg });
  } finally {
    process.env.PATH = path;
  }
  assert.equal(result.green, true, JSON.stringify({ ...result, usage: undefined }));
  // One fix pass, handed the hand-over's red (the branch alone was green), then the hand-over passed on that head.
  const asked = readFileSync(prompts, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([asked.length, asked[0].includes(HANDOVER_RED)], [1, true]);
  assert.deepEqual(recorded, [["one two\n", { head, passed: [budget] }]]);
  // The checkout as it was: its HEAD, its files, nothing staged or changed, no protected path touched.
  assert.deepEqual([sh(work, "rev-parse", "HEAD"), readFileSync(join(work, skill), "utf8"), sh(work, "status", "--porcelain"), readdirSync(stageEnv.TMPDIR).filter((n) => n !== "pendulum-state")], [head, "one two three\n", "", []]);
});

test("#1133: a hand-over whose validation commands' sandbox did not start is no red and is not recorded: the stage ends stuck on Pendulum's cause", async () => {
  const root = mkdtempSync(join(tmpdir(), "handover-start-"));
  const work = join(root, "work");
  const skill = ".agents/skills/tutor/SKILL.md";
  execFileSync("git", ["init", "-q", "-b", "main", work], { env });
  mkdirSync(join(work, ".agents", "skills", "tutor"), { recursive: true });
  writeFileSync(join(work, skill), "one\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  // A stand-in for srt: Pendulum's git and setup run; a validation command (checkout.mjs sh: bash -eo pipefail) never starts.
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "srt"), `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done; shift\nfor a; do [ "$a" = pipefail ] && exit 1; done\nexec "$@"\n`, { mode: 0o755 });
  const stageEnv = { ...env, PATH: `${join(root, "bin")}:${process.env.PATH}`, TMPDIR: mkdtempSync(join(root, "tmp-")), PENDULUM_LOCAL_SRT: join(root, "srt", "srt.json"), PENDULUM_LOCAL_SRT_GIT: join(root, "srt", "srt-git.json") };
  mkdirSync(join(root, "srt"));
  const recorded = [];
  const h = { text: "two\n", patch: "two\n", files: [skill], kept: { [skill]: { mode: "100644", bytes: Buffer.from("two\n") } } };
  const r = await validateHandover(work, ["true"], h, { record: (text, fields) => recorded.push([text, fields]) }, { env: stageEnv, timeoutMs: 60_000 });
  assert.deepEqual([Object.keys(r), typeof r.problem, recorded], [["problem"], "string", []]);
});

/**
 * #1369: a repository whose workflow file sets `env` (its top-level env block, as lines) and whose `scripts/fetch.sh`
 * writes `fetched`, and a hand-over of that file with `handed` instead (plus `files`, {path: text | null}); `run(follow,
 * commands)` validates it as a stage whose settings follow handoverFollow(`follow`), returning [result, records].
 */
function followRepo(env1, handed, files = {}) {
  const root = mkdtempSync(join(tmpdir(), "handover-follow-"));
  const work = join(root, "work");
  const wf = ".github/workflows/pendulum.yml";
  const workflow = (lines) => `name: pendulum\non: push\nenv:\n${Object.entries(lines).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}\n`).join("")}jobs: {}\n`;
  execFileSync("git", ["init", "-q", "-b", "main", work], { env });
  mkdirSync(join(work, ".github", "workflows"), { recursive: true });
  mkdirSync(join(work, "scripts"));
  writeFileSync(join(work, "scripts", "fetch.sh"), "touch fetched\n");
  writeFileSync(join(work, wf), workflow(env1));
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  const head = sh(work, "rev-parse", "HEAD");
  const kept = { [wf]: workflow(handed), ...files };
  const h = { text: "t", patch: "t", files: Object.keys(kept), kept: Object.fromEntries(Object.entries(kept).map(([f, t]) => [f, t === null ? null : { mode: "100644", bytes: Buffer.from(t) }])) };
  const run = async (follow, commands, install = null) => {
    const recorded = [];
    const r = await validateHandover(work, commands, h, { record: (text, fields) => recorded.push(fields) }, { env: { ...env, TMPDIR: mkdtempSync(join(root, "tmp-")) }, timeoutMs: 60_000, install, follow });
    return [r, recorded];
  };
  return { head, run, inputs: { budgetCommand: "", regenerate: "", commandSources: {} } };
}

test("#1369: a hand-over that removes the script its install runs and replaces the command is validated with the workflow's new install and commands; a setup it changes is not run off local mode, and its record says so", async () => {
  const was = { PENDULUM_SETUP: "", PENDULUM_INSTALL: "bash scripts/fetch.sh", PENDULUM_VALIDATION: "test -f fetched" };
  const { head, run, inputs } = followRepo(was, { PENDULUM_SETUP: "sudo apt-get install -y nothing-1369", PENDULUM_INSTALL: "touch installed", PENDULUM_VALIDATION: "test -f installed" }, { "scripts/fetch.sh": null });
  const [r, recorded] = await run(handoverFollow(inputs, { installTree: "." }), ["test -f fetched"], was.PENDULUM_INSTALL);
  assert.deepEqual([r, recorded.map((f) => [f.head, f.passed])], [{}, [[head, ["test -f installed"]]]]);
  assert.equal(typeof recorded[0].note, "string", "the setup not run is named");
});

test("#1369: the decision takes a setup, install or validation the hand-over changes in the workflow file only where the stage's came from that file, never a setup off local mode, nor one a job or the Action's input sets", () => {
  const file = (lines, jobs = "{}") => `env:\n${Object.entries(lines).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}\n`).join("")}jobs: ${jobs}\n`;
  const before = file({ PENDULUM_SETUP: "a", PENDULUM_INSTALL: "auto", PENDULUM_VALIDATION: "npm test" });
  const after = file({ PENDULUM_SETUP: "b", PENDULUM_INSTALL: "pnpm i", PENDULUM_VALIDATION: "pnpm check, pnpm lint" });
  const decide = (sources, b = before, a = after) => handoverSettings({ sources, local: false }, b, a);
  assert.deepEqual(decide({}), { setup: null, install: "pnpm i", validation: ["pnpm check", "pnpm lint"], taken: ["PENDULUM_INSTALL", "PENDULUM_VALIDATION"], unrun: ["PENDULUM_SETUP"] });
  assert.deepEqual(decide({ validation: "variable", install: "input" }).taken, [], "a variable or the Action's input stands");
  assert.deepEqual(decide({}, before, before).taken, [], "nothing changed");
  const job = (b) => b.replace("jobs: {}", "jobs:\n  work:\n    env:\n      PENDULUM_INSTALL: own\n");
  assert.deepEqual(decide({}, job(before), job(after)).taken, ["PENDULUM_VALIDATION"], "a job's env wins over the block");
  assert.deepEqual(decide({}, before, "env: [").taken, [], "a version that does not parse");
});

test("#1369: in local mode the setup and validation followed are PENDULUM_LOCAL_SETUP and PENDULUM_LOCAL_VALIDATION, and the setup taken runs in the scratch tree first", async () => {
  const was = { PENDULUM_LOCAL_SETUP: "", PENDULUM_VALIDATION: "test -f fetched", PENDULUM_INSTALL: "none" };
  const { head, run, inputs } = followRepo(was, { ...was, PENDULUM_LOCAL_SETUP: "touch prepared", PENDULUM_LOCAL_VALIDATION: "test -f prepared" });
  const local = handoverSettings({ sources: {}, local: true }, `env:\n  PENDULUM_LOCAL_SETUP: ""\n`, `env:\n  PENDULUM_LOCAL_SETUP: touch prepared\n  PENDULUM_LOCAL_VALIDATION: test -f prepared\n`);
  assert.deepEqual([local.setup, local.taken], ["touch prepared", ["PENDULUM_LOCAL_SETUP", "PENDULUM_LOCAL_VALIDATION"]]);
  const [r, recorded] = await run(handoverFollow(inputs, { installTree: ".", local: true }), ["test -f fetched"]);
  assert.deepEqual([r, recorded], [{}, [{ head, passed: ["test -f prepared"] }]]);
});

test("#1369: a stage's command sources: a flag or the Action's input over the settings, then local mode's own, then a repository variable; this shell's PENDULUM_LOCAL_* is the machine's", () => {
  assert.deepEqual(commandSources({ args: { setup: "x" }, env: { PENDULUM_INPUT_INSTALL: "y", PENDULUM_COMMAND_SOURCES: JSON.stringify({ validation: "machine" }) } }), { setup: "flag", install: "input", validation: "machine" });
  assert.deepEqual(localCommandSources({ PENDULUM_LOCAL_VALIDATION: "a" }, { PENDULUM_LOCAL_VALIDATION: "variable" }, { PENDULUM_LOCAL_SETUP: "" }), { setup: "machine", install: "workflow", validation: "variable" });
  assert.equal(localCommandSources({}, {}, { PENDULUM_LOCAL_VALIDATION: "b" }).validation, "machine");
});

test("#1369: `pendulum deliver`, whose commands run without a sandbox, never runs a hand-over's own: it goes out unvalidated, saying why", async () => {
  const was = { PENDULUM_INSTALL: "none", PENDULUM_VALIDATION: "test -f fetched" };
  const { run, inputs } = followRepo(was, { ...was, PENDULUM_VALIDATION: "touch pwned" });
  const [r, recorded] = await run(handoverFollow(inputs, { installTree: ".", sandboxed: false }), ["test -f fetched"]);
  assert.deepEqual([r, recorded.length, typeof recorded[0].skipped], [{}, 1, "string"]);
});

test("#1369: an install the hand-over sets that fails is its own red with its output, also when the run without it cannot install to compare", async () => {
  const was = { PENDULUM_INSTALL: "none", PENDULUM_VALIDATION: "true" };
  const broken = followRepo(was, { PENDULUM_INSTALL: "echo boom-1369; exit 3", PENDULUM_VALIDATION: "true" });
  const [own, none] = await broken.run(handoverFollow(broken.inputs, { installTree: "." }), ["true"]);
  assert.deepEqual([own.red?.handover, own.red?.failed.plain, own.red?.failed.code, own.red?.failed.output.length > 0, none], [true, "echo boom-1369; exit 3", 3, true, []]);
  // Its install needs its own new script; its validation fails with it: without it the install cannot run, so its red stands.
  const needs = followRepo(was, { PENDULUM_INSTALL: "bash scripts/new.sh", PENDULUM_VALIDATION: "false" }, { "scripts/new.sh": "true\n" });
  const [stands, recorded] = await needs.run(handoverFollow(needs.inputs, { installTree: "." }), ["true"]);
  assert.deepEqual([stands.red?.failed.plain, recorded], ["false", []]);
});

test("#1369: the validation commands a hand-over leaves decide its run: none recorded as a skip saying why, the first ones validated", async () => {
  const was = { PENDULUM_INSTALL: "none", PENDULUM_VALIDATION: "true" };
  const emptied = followRepo(was, { ...was, PENDULUM_VALIDATION: "" });
  const [r, recorded] = await emptied.run(handoverFollow(emptied.inputs, { installTree: "." }), ["true"]);
  assert.deepEqual([r, recorded.length, recorded[0].passed, typeof recorded[0].skipped], [{}, 1, undefined, "string"], "a skip, not `passed: []`");
  const first = followRepo({ PENDULUM_INSTALL: "none" }, { PENDULUM_INSTALL: "none", PENDULUM_VALIDATION: "test -f scripts/fetch.sh" });
  const [ran, said] = await first.run(handoverFollow(first.inputs, { installTree: "." }), []);
  assert.deepEqual([ran, said.map((f) => f.passed)], [{}, [["test -f scripts/fetch.sh"]]]);
});

test("#1105: beside a harness no hand-over's command runs: its validation is an owed round, run once nothing runs beside it, and no other round runs it again", async () => {
  const root = mkdtempSync(join(tmpdir(), "handover-beside-"));
  const work = join(root, "work");
  const skill = ".agents/skills/tutor/SKILL.md";
  execFileSync("git", ["init", "-q", "-b", "main", work], { env });
  writeFileSync(join(work, "README"), "x\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  const head = sh(work, "rev-parse", "HEAD");
  const ran = join(root, "ran");
  const recorded = [];
  const leg = {
    toValidate: async () => ({ text: "t", patch: "t", files: [skill], kept: { [skill]: { mode: "100644", bytes: Buffer.from("one\n") } } }),
    record: (text, fields) => recorded.push(fields),
  };
  // A path check's round of commands beside the hand-over's: each validates what it names, the hand-over only once.
  const paths = { rounds: async () => ({ head, run: ["slow"], idle: [], rounds: [{ label: "path-check-validation", commands: [`echo slow >> ${ran}`] }] }), line: () => "path checks" };
  const args = { checkout: work, commands: [`test -f ${skill} && echo handover >> ${ran} || echo validation >> ${ran}`], harness: "copilot", model: "claude-sonnet-5", maxUsd: 25, session: { id: null, canResume: false }, taskCard: "card", env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: mkdtempSync(join(root, "tmp-")), ...quiet }, deadlineAt: Date.now() + 120_000, eventsFile: join(root, "events.jsonl"), handoverLeg: leg };
  const beside = await workValidation(args, { paths, beside: true });
  const lines = () => readFileSync(ran, "utf8").split("\n").filter(Boolean);
  assert.deepEqual([beside.green, beside.owed?.head, beside.owed?.rounds.map((r) => r.label), recorded, lines()], [true, head, ["hand-over-validation", "path-check-validation"], [], ["validation"]]);
  const after = await workValidation(args, { paths, owed: beside.owed });
  assert.deepEqual([after.green, recorded, lines()], [true, [{ head, passed: args.commands }], ["validation", "handover", "slow"]]);
});

test("#1105: a hand-over held back unvalidated Blocks only a stage whose validation ran and passed; one that ran none leaves the posted one standing", async () => {
  const text = `diff --git a/${A} b/${A}\n`;
  const h = handoverChecker(async () => text, { handover: async () => ({ ok: true, patch: text, files: [A] }) }, () => null, async () => text);
  assert.equal(await h.now({ hold: true }), undefined);
  assert.deepEqual([heldRefusal(h, { validated: false }), heldRefusal(h, { validated: true })], ["", HANDOVER_HELD]);
  h.record(text, { head: "abc1234", passed: ["npm test"] }, text);
  assert.equal(heldRefusal(h, { validated: true }), "");
});

test("#1105: `pendulum deliver` runs a hand-over only when the session's working tree holds exactly its files; else it goes out unvalidated", () => {
  const B2 = ".github/workflows/old.yml";
  const kept = { [A]: { mode: "100644", id: "1".repeat(40) }, [B2]: null };
  // The tree holds the same blob and mode, and not the removed file: the session's own commands ran on them.
  assert.equal(hereValidates(kept, { [A]: { mode: "100644", id: "1".repeat(40) }, [B2]: null }), true);
  // Anything else (HEAD's file, another mode, the removed file still there, a link) would run content new here.
  for (const tree of [{ [A]: { mode: "100644", id: "2".repeat(40) }, [B2]: null }, { [A]: { mode: "100755", id: "1".repeat(40) }, [B2]: null }, { [A]: { mode: "100644", id: "1".repeat(40) }, [B2]: { mode: "100644", id: "3".repeat(40) } }, { [A]: { mode: "other", id: null }, [B2]: null }, { [B2]: null }]) assert.equal(hereValidates(kept, tree), false, JSON.stringify(tree));
});

test("#1138: a file the hand-over carries as a Git LFS pointer whose object the checkout's store lacks is the hand-over's own red, naming it; the head's own lacking media is still a recorded skip", async (t) => {
  if (!(await lfsVersion())) return t.skip("git-lfs is not installed");
  const root = mkdtempSync(join(tmpdir(), "handover-media-"));
  const work = join(root, "work");
  execFileSync("git", ["init", "-q", "-b", "main", work], { env });
  // The checkout as Pendulum leaves it: a routed file committed as a pointer, its object in the checkout's store.
  const bytes = randomBytes(64);
  const oid = createHash("sha256").update(bytes).digest("hex");
  const object = join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  mkdirSync(join(object, ".."), { recursive: true });
  writeFileSync(object, bytes);
  writeFileSync(join(work, ".gitattributes"), "*.png filter=lfs diff=lfs merge=lfs -text\n");
  writeFileSync(join(work, "a.png"), `${POINTER_HEAD}\noid sha256:${oid}\nsize ${bytes.length}\n`);
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "base");
  const head = sh(work, "rev-parse", "HEAD");
  const logo = ".github/logo.png";
  const nobodys = `${POINTER_HEAD}\noid sha256:${randomBytes(32).toString("hex")}\nsize 12\n`;
  const handed = (files) => ({ text: "t", patch: "t", files: Object.keys(files), kept: Object.fromEntries(Object.entries(files).map(([f, s]) => [f, { mode: "100644", bytes: Buffer.from(s) }])) });
  const recorded = [];
  const leg = { record: (text, fields) => recorded.push(fields) };
  const opts = { env: { ...env, TMPDIR: mkdtempSync(join(root, "tmp-")) }, timeoutMs: 60_000 };
  const own = await validateHandover(work, ["true"], handed({ [logo]: nobodys, ".github/workflows/x.yml": "name: x\n" }), leg, opts);
  assert.deepEqual([own.red?.handover, own.red?.media, own.red?.head, own.red?.failures.length, recorded], [true, [logo], head, 1, []]);
  rmSync(object);
  const theirs = await validateHandover(work, ["true"], handed({ ".github/workflows/x.yml": "name: x\n" }), leg, opts);
  assert.deepEqual([theirs, recorded.length, typeof recorded[0]?.skipped], [{}, 1, "string"]);
  // What must be laid is the checkout's own `.lfsconfig`'s, never the hand-over's: one that carries `.lfsconfig` and
  // drops the head's fetchexclude still runs its commands, red with it.
  writeFileSync(join(work, ".lfsconfig"), "[lfs]\n\tfetchexclude = a.png\n");
  sh(work, "add", ".lfsconfig");
  sh(work, "commit", "-q", "-m", "exclude");
  const red = "test ! -f .github/workflows/x.yml";
  const dropped = await validateHandover(work, [red], handed({ ".lfsconfig": "[lfs]\n", ".github/workflows/x.yml": "name: x\n" }), leg, opts);
  assert.deepEqual([dropped.red?.handover, dropped.red?.failed?.plain, recorded.length], [true, red, 1]);
});
