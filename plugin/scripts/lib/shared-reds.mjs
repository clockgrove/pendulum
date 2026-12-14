// One red shared by several Objectives (#1223). A red of the local validation commands that triage reads, at its floor,
// as in files the pull request does not change and no part of its Objective's goal (triage.mjs commandBase `outside`),
// and that the default branch's head does not fail the same way (reds.mjs commandsDetail), is no red this Objective's
// change caused. Each stage that meets one keeps a sighting of it on its PR: the default branch's head, the commands,
// their exits and what each printed (its failure lines and its output's end, held secrets masked). Before its fix pass,
// a stage reads the sightings on every other open Objective PR. When every failing command has a sibling's sighting with
// the same exit that the same-failure check (triage.mjs openTriage `same`) judges the same failure, the red is shared:
// the stage starts no fix pass and ends waiting for the default branch's head to move (base-wait.mjs, its record's
// `shared`), and the operator is told once: one comment, on the PR of the first Objective that saw it, names the
// commands, their failure lines and every Objective the red hit, edited as more meet it. The sibling, at its next red,
// finds this stage's sighting the same way. A red that is this Objective's alone, which its one fix pass fenced to its
// own files left as it was, is marked on its sighting (`left`) and told once, in the same notice naming this Objective
// alone: the stage ends waiting for the default branch's head to move, and a later stage meeting the same red starts no
// fix pass for it. A stage whose validation passes takes its sighting and its notice down, so a later red is noticed
// afresh. Nothing here reads a red's text to decide: the same-failure check does, and the rest is the records' fields.
import { FAILURE_LINES } from "./failure-lines.mjs";
import { listComments, rest } from "./github.mjs";
import { log, redactSecrets } from "./inputs.mjs";
import { isSelf, quietRef } from "./logic.mjs";
import { openPrsOf } from "./overlap.mjs";
import { commandRun, commandSide } from "./reds.mjs";
import { newestRecord, recordJson } from "./base-wait.mjs";

const SIGHT_MARK = (issue) => `<!-- pendulum:${Number(issue)}:outside-red `;
const NOTICE_MARK = (issue) => `<!-- pendulum:${Number(issue)}:shared-red `;

/** One failing command as a sighting keeps it: its exit, and its failure lines and output's end (reds.mjs commandRun), secrets masked. */
const sideOf = (f) => {
  const run = commandRun(f);
  // As many failure lines as a fix pass's prompt shows (failure-lines.mjs FAILURE_LINES): the signature's own can run to
  // hundreds, past what one GitHub comment holds (65,536 characters).
  return { window: redactSecrets(String(run.window ?? "")), lines: (run.lines ?? []).slice(0, FAILURE_LINES.lines).map((l) => redactSecrets(String(l))) };
};

/**
 * A sighting of a red outside the change (`failures`, runValidation's failing commands) on Objective `issue`'s PR: the
 * default branch `branch` and its head `sha` when the stage read the red against it, each command's exit (`codes`) and
 * printed failure (`sides`), whether this Objective's fix pass, fenced to its own files, left it as it was (`left`), then
 * a line for people.
 */
export function sightingBody(issue, { branch, sha, failures, left = false }) {
  const jobs = failures.map((f) => f.command);
  const data = recordJson({ branch, sha, jobs, codes: Object.fromEntries(failures.map((f) => [f.command, f.code ?? null])), sides: Object.fromEntries(failures.map((f) => [f.command, sideOf(f)])), left: !!left });
  return `${SIGHT_MARK(issue)}${data} -->\nPendulum: ${jobs.join(", ")} ${jobs.length > 1 ? "fail" : "fails"} here in files this change does not touch, and not on \`${branch}\` (${String(sha).slice(0, 7)}); kept so that another Objective's stage meeting the same red knows it is shared.`;
}

/** The PR's newest sighting (sightingBody), by Pendulum itself or someone who can push: {id, branch, sha, jobs, codes, sides, left, at, own}, or null. */
export function sightingRecord(comments, issue) {
  return newestRecord(comments, SIGHT_MARK(issue), (d, jobs, c) => {
    const codes = d.codes && typeof d.codes === "object" ? d.codes : {};
    const sides = d.sides && typeof d.sides === "object" ? d.sides : {};
    const side = (j) => ({ window: String(sides[j]?.window ?? ""), lines: Array.isArray(sides[j]?.lines) ? sides[j].lines.map(String) : [] });
    return { id: c.id, branch: d.branch, sha: d.sha, jobs, codes: Object.fromEntries(jobs.map((j) => [j, Number.isInteger(codes[j]) ? codes[j] : null])), sides: Object.fromEntries(jobs.map((j) => [j, side(j)])), left: d.left === true, at: Date.parse(c.created_at), own: isSelf(c) };
  });
}

/**
 * Whether a red outside the change (`failures`) is one a sibling's stage met (`sightings`: sightingRecord's, each with
 * its `issue`): every failing command has a sighting of it with the same exit that `same` (triage.mjs openTriage
 * `same`, as reds.mjs baseMatch asks it) judges the same failure. {with: the sibling Objectives, each once, sorted;
 * said: how each command was judged}; `with` is empty when any command has none, or nothing could judge.
 */
export async function sharedWith({ failures, sightings, same }) {
  if (!same || !failures.length) return { with: [], said: [] };
  const hit = new Set();
  const said = [];
  for (const f of failures) {
    const code = f.code ?? null;
    const mine = commandSide(f.command, commandRun(f), "in this stage");
    let found = false;
    for (const s of sightings.filter((x) => x.jobs.includes(f.command) && x.codes[f.command] === code)) {
      const j = await Promise.resolve()
        .then(() => same(mine, commandSide(f.command, s.sides[f.command], `in #${s.issue}'s stage`)))
        .catch(() => null);
      if (!j?.same) continue;
      found = true;
      hit.add(s.issue);
      said.push(`${f.command}: ${quietRef(s.issue)}, ${j.said}`);
    }
    if (!found) return { with: [], said: [] };
  }
  return { with: [...hit].sort((a, b) => a - b), said };
}

/**
 * Whether the red in hand (`failures`) is the one this Objective's earlier sighting (`prev`, sightingRecord's, on its PR
 * `issue`) marks `left`: its fix pass, fenced to the Objective's own files, left it as it was. The same rule as a
 * sibling's (sharedWith): every command with the same exit, judged the same failure by `same`.
 */
export async function leftBefore({ issue, prev, failures, same }) {
  if (!prev?.left) return false;
  return (await sharedWith({ failures, sightings: [{ ...prev, issue }], same })).with.length > 0;
}

/**
 * The one notice of a shared red, on the PR of Objective `issue`: the default branch and its head, the commands
 * (`jobs`), every Objective the red hit (`objectives`), the failure lines of the first command (`lines`, as its runner
 * printed them, naming the failing file) and the mention (`notify`).
 */
export function noticeBody(issue, { branch, sha, jobs, objectives, lines = [], notify = "" }) {
  const data = recordJson({ branch, sha, jobs, objectives });
  // Quoted as an indented code block, which no text in a line can end.
  const quoted = lines.slice(0, FAILURE_LINES.lines).map((l) => `    ${redactSecrets(String(l))}`);
  const fail = jobs.length > 1 ? "fail" : "fails";
  const named = jobs.map((j) => `\`${j}\``).join(", ");
  return [
    `${NOTICE_MARK(issue)}${data} -->`,
    objectives.length > 1
      ? `Pendulum: ${named} ${fail} the same way in the stages of ${objectives.map(quietRef).join(", ")}, in files none of their changes touch, and not on \`${branch}\`. None of them gets a fix pass for it: each waits for \`${branch}\`'s head to move, then runs its validation again.`
      : `Pendulum: ${named} ${fail} in the stage of ${quietRef(objectives[0])}, in files its change does not touch, and not on \`${branch}\`; its one fix pass, fenced to its own files, left it as it was. It gets no other fix pass for it: it waits for \`${branch}\`'s head to move, then runs its validation again.`,
    ...(quoted.length ? ["", ...quoted] : []),
    "",
    `Fix it on \`${branch}\`.${notify ? ` @${notify}` : ""}`,
  ].join("\n");
}

/** The PR's newest notice (noticeBody), by Pendulum itself or someone who can push: {id, branch, sha, jobs, objectives, own}, or null. */
export function noticeRecord(comments, issue) {
  return newestRecord(comments, NOTICE_MARK(issue), (d, jobs, c) => ({ id: c.id, branch: d.branch, sha: d.sha, jobs, objectives: Array.isArray(d.objectives) ? d.objectives.filter((n) => Number.isSafeInteger(n) && n > 0) : [], own: isSelf(c) }));
}

/**
 * Where the one notice of a red shared with `found` (sharedWith's) goes (pure): `read` is each open Objective PR as
 * read ({issue, pr, comments}, this stage's own among them), `sightings` the siblings'. An existing notice of the same
 * commands that names this Objective or one it shares the red with is edited; else a new one goes on the PR of the
 * sibling that saw the red first. {issue, pr, existing (noticeRecord, or null), objectives}.
 */
export function noticeAt({ issue, jobs, found, read, sightings }) {
  const hit = new Set([issue, ...found]);
  const same = (a) => a.length === jobs.length && a.every((j) => jobs.includes(j));
  for (const x of read) {
    const n = noticeRecord(x.comments, x.issue);
    if (n && same(n.jobs) && n.objectives.some((o) => hit.has(o))) return { issue: x.issue, pr: x.pr, existing: n, objectives: [...new Set([...n.objectives, ...hit])].sort((a, b) => a - b) };
  }
  const first = sightings.filter((s) => found.includes(s.issue)).sort((a, b) => (a.at || 0) - (b.at || 0))[0];
  return { issue: first.issue, pr: first.pr, existing: null, objectives: [...hit].sort((a, b) => a - b) };
}

/** The failure lines a notice quotes: the first failing command's, as its runner printed them. */
const linesOf = (failures) => (failures[0].lines?.length ? failures[0].lines : (commandRun(failures[0]).lines ?? []));

/** What a stage whose validation passes takes down from its PR's `comments` (pure): each sighting and notice of its own, by id. */
export function takenDown(comments, issue) {
  return (comments || []).flatMap((c) => [sightingRecord([c], issue), noticeRecord([c], issue)]).filter((r) => r?.own).map((r) => r.id);
}

/**
 * The stage's side of shared reds for Objective `issue`'s PR `prNumber` (validationLoop `sharedReds`).
 * share({failures, branch, sha, same}): keeps this red's sighting on the PR, its `left` kept when the red is the one its
 * earlier sighting marked so (leftBefore), reads the other open Objective PRs and decides (sharedWith); a shared red
 * writes or edits the one notice (noticeAt). Resolves {with, said, left, notice?}; a read or a write that fails is logged
 * and resolves {with: []}, so the red goes to its fix pass. left({failures, branch, sha}): marks this red's sighting
 * `left` and writes the notice on this PR naming this Objective, unless its notice of the same commands stands.
 * clear(): takes down this PR's sighting and notice (takenDown), once the stage's validation passes. `token`: the
 * stage's token, or a function giving it as it is now.
 */
export function openSharedReds({ repo, issue, prNumber, token, notify = "" }) {
  const auth = () => ({ token: typeof token === "function" ? token() : token });
  const put = (existing, number, body) => (existing?.own ? rest(`repos/${repo.full}/issues/comments/${existing.id}`, { ...auth(), method: "PATCH", body: { body } }) : rest(`repos/${repo.full}/issues/${number}/comments`, { ...auth(), method: "POST", body: { body } }));
  return {
    async share({ failures, branch, sha, same }) {
      try {
        const mine = await listComments(repo, prNumber, auth());
        const prev = sightingRecord(mine, issue);
        const left = await leftBefore({ issue, prev, failures, same });
        await put(prev, prNumber, sightingBody(issue, { branch, sha, failures, left }));
        const others = (await openPrsOf(repo, auth())).filter((x) => x.issue !== issue);
        const read = [{ issue, pr: prNumber, comments: mine }, ...(await Promise.all(others.map(async (x) => ({ issue: x.issue, pr: x.pr.number, comments: await listComments(repo, x.pr.number, auth()).catch(() => []) }))))];
        const sightings = read.slice(1).flatMap((x) => {
          const s = sightingRecord(x.comments, x.issue);
          return s ? [{ ...s, issue: x.issue, pr: x.pr }] : [];
        });
        const found = { ...(await sharedWith({ failures, sightings, same })), left };
        if (!found.with.length) return found;
        const jobs = failures.map((f) => f.command);
        const at = noticeAt({ issue, jobs, found: found.with, read, sightings });
        await put(at.existing, at.pr, noticeBody(at.issue, { branch, sha, jobs, objectives: at.objectives, lines: linesOf(failures), notify }));
        return { ...found, notice: { issue: at.issue, pr: at.pr } };
      } catch (e) {
        log(`shared red: the sightings on the open Objective PRs could not be read or written (${String(e?.message || e).slice(0, 160)}); the red goes to its fix pass`);
        return { with: [], said: [] };
      }
    },
    async left({ failures, branch, sha }) {
      try {
        const mine = await listComments(repo, prNumber, auth());
        await put(sightingRecord(mine, issue), prNumber, sightingBody(issue, { branch, sha, failures, left: true }));
        const jobs = failures.map((f) => f.command);
        const n = noticeRecord(mine, issue);
        if (n && n.jobs.length === jobs.length && jobs.every((j) => n.jobs.includes(j))) return;
        // A new comment, never an edit of another red's notice: GitHub notifies the mention on a new one only.
        await put(null, prNumber, noticeBody(issue, { branch, sha, jobs, objectives: [issue], lines: linesOf(failures), notify }));
      } catch (e) {
        log(`shared red: the sighting or notice on PR #${prNumber} could not be written (${String(e?.message || e).slice(0, 160)})`);
      }
    },
    async clear() {
      const ids = await listComments(repo, prNumber, auth()).then(
        (c) => takenDown(c, issue),
        () => [],
      );
      for (const id of ids) await rest(`repos/${repo.full}/issues/comments/${id}`, { ...auth(), method: "DELETE" }).catch((e) => log(`shared red: a record on PR #${prNumber} could not be taken down (${String(e?.message || e).slice(0, 120)})`));
    },
  };
}
