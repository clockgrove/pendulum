// Every stage that resolves a conflict with the default branch goes through resolveMerge. Pendulum merges in its
// mirror and commits a draft with git's conflict markers in the conflicted files (outbox.mjs draft); the conflict pass
// finishes the merge in the checkout, changing any file it needs; Pendulum builds the merge commit from what the pass
// chose (its changes to tracked files, the new files it staged) and checks exact facts only (outbox.mjs result). Whether the resolution is right is judged once, where changes
// are judged: by the repository's checks on the pull request and the review of the resolution (review.mjs
// resolutionBrief). What the harness does with git is never read.
import { githubNow } from "./github.mjs";
import { USAGE_LIMIT, ranNoTurn } from "./harness.mjs";
import { shellQuote } from "./handover.mjs";
import { commandFailed, log } from "./inputs.mjs";
import { QUESTION_CAUSE, conflictFiles, conflictsAt, cutOffStop, decisionsSection, ontoRecord, standingQuestions } from "./logic.mjs";
import { unreachable } from "./network.mjs";
import { cutOffStands } from "./usage.mjs";

const SIDE = { main: "the default branch", branch: "the branch" };
const lines = (c) => c.added + c.removed;
/** A git command of the pass's checkout as a brief prints it: `argv` after `git`, each argument past the subcommand quoted for a shell. */
export const gitCommand = ([sub, ...args]) => ["git", sub, ...args.map((a) => (a === "--" ? a : shellQuote(a)))].join(" ");
const command = (argv) => `\`${gitCommand(argv)}\``;

/** #1498: the files a draft merge (outbox.mjs box.draft) leaves for Pendulum's conflict step: its conflicted files, then the lockfiles it regenerates. */
export const draftFiles = (draft) => [...(draft.conflicts ?? []), ...(draft.relock ?? []).map((r) => r.path)];

/** A conflict only a person can resolve, before any pass. A new branch also names why it needed the merge. */
export function manualConflict(draft, defaultBranch, branch, cause = "") {
  if (!draft || draft.problem) return "";
  const where = draft.handover.length ? `in protected paths, which its agent never resolves: ${draft.handover.slice(0, 10).join(", ")}` : draft.person.length ? `where no edit of a text file resolves it: ${draft.person.slice(0, 10).map((x) => `${x.path} (${x.why})`).join(", ")}` : "";
  return where ? `merging ${defaultBranch} into ${branch}${cause ? ` ${cause}` : ""} conflicts ${where}` : "";
}

/** Give a protected conflict back to its owner before touching the checkout. */
export async function manualUpdate({ repo, issue, token, defaultBranch, branch }, draft, notify) {
  const reason = manualConflict(draft, defaultBranch, branch);
  if (reason && draft.handover.length) await notify(repo, issue, { paths: draft.handover, defaultBranch }, token).catch((e) => log(`hand-over notice: ${String(e?.message || e).slice(0, 120)}`));
  return reason;
}

export const manualMergeFix = (defaultBranch, branch) => `Fix by merging \`origin/${defaultBranch}\` into \`${branch}\` by hand, resolving those files, and pushing it.`;

/**
 * The parents to commit and revisions to diff for a draft. Built ahead, the explicit merge base is not a
 * parent. A base merged with a later catch-up exists only in the mirror, so send it with the draft.
 */
export function draftPlan({ from, onto, since, under }) {
  return {
    parents: under ? [onto] : [from, onto],
    branch: under ? [under, from] : [`${onto}...${from}`],
    main: under ? [under, onto] : [`${from}...${onto}`],
    extra: under && under !== since ? { "draft-base": under } : {},
  };
}

/**
 * #1465: what the conflict pass is given for the conflicted file `path` of `draft` (outbox.mjs draft), from its
 * `shapes`: {lines, main, branch}. `lines`: each side's count of lines its change to the whole file adds and removes,
 * a fact the brief states and nothing decides on; `main` and `branch`, each {version, change}: git's arguments that
 * print, in the pass's checkout, that side's file and that side's own change to it from the merge base. Null for a file
 * a side deleted or both added, which has no such change.
 */
export function rebuildOf(draft, path) {
  const shape = draft.shapes.get(path);
  if (!shape) return null;
  const plan = draftPlan(draft);
  const side = (head, range) => ({ version: ["show", `${head}:${path}`], change: ["diff", ...range, "--", path] });
  return { lines: { main: lines(shape.main), branch: lines(shape.branch) }, main: side(draft.onto, plan.main), branch: side(draft.from, plan.branch) };
}

/**
 * What a brief says of a repository that names a regeneration command (`regenerate`), "" with none: the pass runs it
 * for a file it writes only when it can run in the checkout, and resolves the file as text otherwise.
 */
const regenerated = (regenerate) =>
  regenerate
    ? ` The repository's regeneration command is \`${regenerate}\`. Where a conflicted file is written by that command and the command can run in this checkout, resolve the other files first, run it, and keep what it wrote in place of a merge by hand. Where it cannot run here, resolve the file as text like any other.`
    : "";

/** The exit record's file in $PENDULUM_OUT (handoff.mjs OUT_FILES), where a conflict pass asks its Question. */
export const EXIT_FILE = "exit.json";

/**
 * #1595: what a conflict pass's merge (outbox.mjs box.result) fails on, as the one more pass is told it and a Block says
 * it: `marked`, the files that hold conflict marker lines neither side's file has; `guarded`, the protected or read-only paths
 * the pass changed, which no push of an agent's takes. "" when it fails on neither.
 */
export function factsSaid({ marked = [], guarded = [] } = {}) {
  return [
    marked.length ? `${conflictFiles(marked)} still ${marked.length > 1 ? "hold" : "holds"} conflict marker lines (\`<<<<<<< \`, \`=======\` or \`>>>>>>> \`) that neither side's file has` : "",
    guarded.length ? `${conflictFiles(guarded)} ${guarded.length > 1 ? "are protected paths" : "is a protected path"} the pass changed, which Pendulum never pushes from an agent` : "",
  ].filter(Boolean).join("; ");
}

/**
 * #1595: what a conflict pass is told once of a merge that can be pushed (outbox.mjs box.result), "" with nothing to
 * say: `unstaged`, the new files it left unstaged, which the merge does not hold; `oneSided` (`branch` or `main`), that
 * the merge's tree is exactly that side's own. Neither stops the push: the pass may mean both.
 */
export function adviceSaid({ unstaged = [], oneSided = "" } = {}) {
  return [
    unstaged.length ? `${conflictFiles(unstaged)} ${unstaged.length > 1 ? "are new files" : "is a new file"} you left unstaged, so the merge does not hold ${unstaged.length > 1 ? "them" : "it"}: \`git add\` each one the merge needs, and leave the rest as ${unstaged.length > 1 ? "they are" : "it is"}` : "",
    oneSided ? `the merge's files are exactly ${SIDE[oneSided]}'s own, so nothing of ${SIDE[oneSided === "main" ? "branch" : "main"]}'s change is in it: if a reset or a checkout of one side did that, bring the other side's change back` : "",
  ].filter(Boolean).join("; ");
}

/**
 * #1595: where the branch's work is when a conflict stops a stage and that work (`sha`) is on no branch on GitHub, as
 * the notice says it: kept in the Objective's clone under `ref` (outbox.mjs keepUnpushed), or, with none, not kept.
 */
export const unpushedSaid = ({ branch, defaultBranch, sha, ref = null }) =>
  ref
    ? `${branch}'s work (${sha.slice(0, 7)}) is on no branch on GitHub yet: it is kept in this Objective's clone as \`${ref}\`, where the next work stage starts`
    : `${branch}'s work (${sha.slice(0, 7)}) is on no branch on GitHub and was not kept: the next work stage starts again from ${defaultBranch}`;

/**
 * #1595: what a conflict pass run after a work pass hands resolveMerge as `clear` and `exit`, so the work pass's own
 * exit record stays the stage's: nothing is cleared, and the pass's Question is an exit record written since.
 * `written()`: when the exit record was last written (handoff.mjs exitWritten); `read()`: the record now.
 */
export async function exitSince({ written, read }) {
  const before = await written();
  return { clear: async () => {}, exit: async () => ((await written()) === before ? null : read()) };
}

/**
 * The conflict pass's brief, and nothing else (no task card): the draft merge the checkout is on, its conflicted files
 * and where each side is, and that Pendulum builds the merge from its changes to tracked files and the new files it stages. #1595: the pass works as a work pass
 * does. It finishes the merge as a whole, changing, adding, moving or deleting any file the merge needs, and may rebuild
 * a file on the default branch's version; it reads the Objective, and the maintainers' decisions and answers
 * (`decisions`, session.mjs objectiveDecisions, each under its key: logic.mjs decisionsSection), which settle what they
 * name (#1608); a choice between two values it records under the PR's Assumptions, and it asks a Question only under
 * the Question rule, in EXIT_FILE. `cause` says why the branch fell behind. `failed` (factsSaid): what Pendulum's exact
 * check found in the merge a pass before left, for the one more pass it gets; `advice` (adviceSaid): what that pass is
 * told once of a merge that can be pushed. #1465: each file both sides changed is
 * listed with both sides' versions and both sides' own changes from the merge base (rebuildOf). `regenerate`: the
 * repository's regeneration command. #1498: the draft's lockfiles Pendulum regenerates itself (`draft.relock`) are named
 * as such, never as files to resolve.
 */
export function conflictBrief({ branch, defaultBranch, draft, cause = "after a sibling merged", failed = "", advice = "", unasked = false, regenerate = "", decisions = [] }) {
  const files = draft.conflicts;
  const relock = draft.relock ?? [];
  const relocked = relock.length
    ? ` Pendulum put the default branch's ${relock.map((r) => `${JSON.stringify(r.path)} (regenerated with \`${r.command}\`)`).join(", ")} in the merge, and once you stop it regenerates ${relock.length > 1 ? "each" : "it"} from the manifests as your working tree has them: leave ${relock.length > 1 ? "those lockfiles" : "that lockfile"} alone.`
    : "";
  if (!files.length) return `Your branch ${branch} fell behind ${defaultBranch} ${cause}. Pendulum merged origin/${defaultBranch} (${draft.onto}) into it and committed the merge as a draft, which your checkout is on; it holds no conflict for you to resolve.${relocked} Change nothing, and stop.`;
  const entry = (p) => {
    const re = rebuildOf(draft, p);
    if (!re) return `- ${JSON.stringify(p)}`;
    const side = (s) => `${SIDE[s]}'s version ${command(re[s].version)} and its own change from the merge base ${command(re[s].change)} (${re.lines[s]} lines of the whole file added or removed)`;
    return `- ${JSON.stringify(p)}: ${side("main")}; ${side("branch")}`;
  };
  const head = failed
    ? `You worked on Pendulum's draft merge of origin/${defaultBranch} (${draft.onto}) into ${branch}, and the merge built from what you left cannot be pushed: ${failed}.${advice ? ` Also, ${advice}.` : ""} Put that right in the working tree, which is as you left it. The draft's conflicted files were:`
    : advice
      ? `You worked on Pendulum's draft merge of origin/${defaultBranch} (${draft.onto}) into ${branch}, and Pendulum built the merge from what you left. Before it is pushed: ${advice}. Put right what is not as you mean it, in the working tree, which is as you left it; change nothing where it is. The draft's conflicted files were:`
      : `Your branch ${branch} fell behind ${defaultBranch} ${cause}, and they conflict. Pendulum merged origin/${defaultBranch} (${draft.onto}) into it and committed the merge as a draft, which your checkout is on: everything git could merge is merged, and ${files.length > 1 ? `these ${files.length} files hold` : "this file holds"} git's conflict markers (\`<<<<<<< ${draft.from}\`, \`=======\`, \`>>>>>>> ${draft.onto}\`).`;
  const whole = `Finish the merge so that it is right as a whole: it keeps what the default branch's change does and what this branch's change does, and the repository's tests and checks pass on it. Resolve every conflict and leave no marker line. Beyond the conflicted files, change, add, move or delete any file the merge needs: an index that lists a file you renumber, a reference to one you move, a test that covers what you combined.`;
  const rebuild = files.some((p) => rebuildOf(draft, p))
    ? ` Read both sides' changes to a file before you resolve it, and decide each conflicted region on its own. Where one side rewrote the region (replaced or restructured it, where the other only edited within it), take that side's text of the region as it stands, whole, and re-apply the other side's change to it by intent: what that change adds, removes or renames, carried to where the content is now. You may rebuild a whole file on the default branch's version that way. Never splice the old shape back in, and leave out only an edit to lines the rewrite removed outright, which has nothing left to apply to.`
    : "";
  const both = ` Where each side added a different file at one path and each is an item of its own (one of a series, or applied, run or read once as a unit), keep the default branch's file there exactly as it is and write the branch's, whole, at a new path, the next free one where the repository numbers or orders them; carry into it whatever has to change with its place, and update what lists or refers to it. Only where the project can have just one file at that path, combine them there, keeping all that both bring. A file one side deleted can be kept, adapted or deleted; where you delete one the other side changed, carry that change to where the file's content moved.`;
  const choose = `The Objective is \`$PENDULUM_IN/issue.md\`, and the maintainers' decisions and answers are below where there are any: what one of them settles is settled, so apply it. Where both sides give one thing two different values and nothing settles it, choose as the pendulum-objective-plan skill's Question rule says: choose the value that keeps both changes working, and record it as an item under Assumptions in \`$PENDULUM_OUT/pr.md\` (where that file is not there yet, start it as a copy of \`$PENDULUM_IN/pr.md\`; change nothing else of it), saying both values, the one the merge has and why. Ask a Question only where that rule calls for one: write \`$PENDULUM_OUT/${EXIT_FILE}\` as {"exit": "question", "questions": [{"question": "...", "test": "contract" | "decision" | "access", "existing": "..."}]}, and nothing of the merge is pushed until it is answered.${unasked ? " The Question your last pass asked named no test of that rule, so it was not asked: choose, and record the choice." : ""}`;
  const plan = draftPlan(draft);
  const how = `Pendulum builds the merge commit, with ${plan.parents.join(" and ")} as its ${plan.parents.length === 1 ? "parent" : "parents"}, from what you leave: every change and deletion of a tracked file in your working tree, and each new file you staged. So \`git add\` each new file the merge needs (one you renumber or move a file to, a new test); a new file left unstaged is not in the merge. You need not commit. Run no reset, stash, rebase or checkout of a commit: each replaces files in your working tree, your own work among them. A change to a protected path is not pushed: leave those as the draft has them. Never fetch or pull. The branch's version of a file is \`git show ${draft.from}:<path>\`, the default branch's \`git show ${draft.onto}:<path>\`, and the branch's whole change \`git diff ${plan.branch.join(" ")}\`. Run the tests that cover what you resolved. Then stop.`;
  const decided = decisionsSection(decisions, undefined, { reviewer: true });
  return `${head}${relocked}\n\n${files.map(entry).join("\n")}\n\n${whole}${rebuild}${both}${regenerated(regenerate)}\n\n${choose}\n\n${how}${decided ? `\n\n${decided}` : ""}`;
}

/**
 * #1348: the pass that redoes the work's commits a person's push to the branch left uncarried (outbox.mjs box.push,
 * `took`: its `to`, the person's head the branch and the checkout are on now; `lost`, the commits not carried, with the
 * files each conflicted in; `tried`, the head Pendulum tried to push, which holds them, in the checkout as
 * refs/pendulum/dropped).
 */
export function droppedBrief({ branch, took }) {
  const list = took.lost.map((d) => `- ${d.sha}${d.paths.length ? `: ${d.paths.map((p) => JSON.stringify(p)).join(", ")}` : " (a merge)"}`).join("\n");
  return [
    `While you worked, someone else pushed ${took.to} to ${branch}. Pendulum took it as the branch's newest state: your checkout is on it now, with every commit of yours carried onto it that applied cleanly. The commit${took.lost.length > 1 ? "s" : ""} below could not be carried, because ${took.lost.length > 1 ? "they conflict" : "it conflicts"} with that push, where named:`,
    list,
    `Redo ${took.lost.length > 1 ? "their" : "its"} change on the branch as it stands, keeping the other push's change, and commit. Your earlier head is \`refs/pendulum/dropped\` (${took.tried}): \`git show <sha>\` shows each commit, \`git diff ${took.to} refs/pendulum/dropped -- <path>\` the difference in a file. Never fetch, pull, rebase or reset. You may run the tests that cover these files. Then stop. Do not ask questions.`,
  ].join("\n\n");
}

/**
 * #1348: after the pass droppedBrief asked for, whether the stage Blocks: {why, reason}, `why` null when it goes on to
 * validation, which decides whether the work is on the branch. `pass`: the pass's record, null when none could run (a
 * cap, a refusal, the deadline: why `none`); `died`: the pass died (session.mjs crashed); one that ended early is why
 * `ended`; `lostAgain`: its own push lost commits to another person's push (why `lost`). A pass that committed nothing
 * is no Block: the person's push may hold the same change made another way. `what` and `kept` name the commits and
 * where they are kept, in the reason.
 */
export function droppedRedoBlock({ what, kept, pass, died = false, lostAgain = false }) {
  if (!pass) return { why: "none", reason: `${what}, and no pass was left to redo them (a cap, a refusal or the deadline); they are kept at ${kept}` };
  const early = pass.timedOut ? "its time ran out" : pass.budgetExceeded ? "its budget ran out" : pass.refusal ? "the provider refused it" : died ? "it died" : "";
  if (early) return { why: "ended", reason: `${what}, and the pass that redoes them ended early (${early}); they are kept at ${kept}` };
  if (lostAgain) return { why: "lost", reason: `${what}, and the pass's own commits met another such push; the work is kept at ${kept}` };
  return { why: null, reason: "" };
}

/**
 * #1595: the one implementation of a conflict's resolution, for every stage that meets one. `draft` is Pendulum's draft
 * merge (outbox.mjs draft), which the checkout is on. In order:
 * - the conflict pass, on conflictBrief: `render()` writes $PENDULUM_IN first (handoff.mjs render), then
 *   `run(brief, {again})` runs one harness pass on the checkout with the stage's own harness, caps and bookkeeping and
 *   resolves its record; `first` is the record of a pass the stage already ran on that brief (a send-back's work loop,
 *   which rendered for it), so none is run here. A draft with no conflicted file (only lockfiles Pendulum regenerates)
 *   gets no pass. A pass run here that its provider or the network cut off (usage.mjs cutOffStands) stops with cause
 *   `outage`;
 * - its Question: `exit()` is the pass's exit record ($PENDULUM_OUT's EXIT_FILE, handoff.mjs exitFromOut), which
 *   `clear()` removed before the pass (after a work pass, whose record stays: exitSince). One whose questions name a
 *   test of the Question rule (logic.mjs standingQuestions) stops with cause QUESTION_CAUSE and the questions as the
 *   reason, which every route asks (logic.mjs questionAsked); nothing is built or pushed, and the next pass has the
 *   answer among its decisions;
 * - the merge, built from what the pass chose and checked on exact facts (outbox.mjs result): its parents, no
 *   conflict marker line the merge added, no unmerged path, no protected path changed. A failed fact gets one more pass
 *   told the fact, when `more()` says one may run (the stage's caps and deadline) and it ran a turn; then the merge is
 *   built and checked again. That pass is also told, and a merge that fails no fact gets it to be told (adviceSaid): the
 *   new files it left unstaged, and that the merge's files are exactly one side's. Told once, neither stops the push;
 * - the regeneration check (`regenerate.check(paths)`) on the declared generated paths the draft took the default
 *   branch's side of; `regenerate.command` is the repository's command, which the brief names.
 * Resolves "" with the checkout on the merge, which the caller pushes (outbox.mjs push: the secret, protected-path and
 * setup checks of any push), else why not, with the outbox blocked so nothing of it goes out. No model judges the merge
 * here. Both sides stay in history and the branch on GitHub is never forced; a merge that fails its facts is not kept:
 * the reason names the files, and the next stage merges again. Work that is on no branch on GitHub when the stage stops
 * (a new branch's catch-up, `draft.from` not the branch's head there) is kept by `keep(sha)`, which resolves the ref it
 * is under or null, and the reason says where it is (unpushedSaid).
 */
export async function resolveMerge({ outbox, draft, branch, defaultBranch, cause, run, first, more = () => true, exit = () => null, clear = async () => {}, render = async () => {}, keep = null, regenerate = null, decisions = [] }) {
  const brief = (also = {}) => conflictBrief({ branch, defaultBranch, draft, cause, regenerate: regenerate?.command ?? "", decisions, ...also });
  // Where the branch's own work is when the stage stops here: on GitHub's branch, or, a new branch's, on none.
  const where = async () => (draft.from === outbox.expected() ? "" : unpushedSaid({ branch, defaultBranch, sha: draft.from, ref: keep ? await keep(draft.from) : null }));
  const stop = async (why, opts, asWas = "") => {
    const unpushed = await where();
    const reason = unpushed ? `${why}; ${unpushed}` : asWas ? `${why}, so ${asWas}` : why;
    outbox.block(reason, opts);
    log(reason);
    return reason;
  };
  // The pass's standing Question, and whether it asked one that names no test (told to the one more pass).
  const asked = async () => {
    const record = await exit();
    if (record?.exit !== "question") return { questions: [], unasked: false };
    const questions = standingQuestions(record);
    return { questions, unasked: !questions.length };
  };
  const question = (qs) => stop(`merging \`${defaultBranch}\` into ${branch}, the conflict pass asks: ${qs.join(" ")} Answer in a comment on the issue; the next conflict pass applies it. Nothing of this merge was pushed`, { cause: QUESTION_CAUSE });
  if (draft.conflicts.length && first === undefined) {
    await render();
    await clear();
    const last = await run(brief());
    if (last && cutOffStands(last)) return stop(`the conflict pass on ${branch}'s conflict with \`${defaultBranch}\` did not finish: ${cutOffStop(last).reason}; nothing was pushed`, { cause: "outage" });
  }
  let said = await asked();
  if (said.questions.length) return question(said.questions);
  let built = await outbox.result(draft);
  const failed = () => (built.problem ? "" : factsSaid(built));
  // Told once, to a pass that ran: a merge the pass may mean as it is goes out after it, whatever it holds then.
  const advice = () => (built.problem || !draft.conflicts.length ? "" : adviceSaid(built));
  if ((failed() || advice()) && more()) {
    log(`conflict pass: ${[failed(), advice()].filter(Boolean).join("; ")}; one more pass, told so`);
    await clear();
    const again = await run(brief({ failed: failed(), advice: advice(), unasked: said.unasked }), { again: true });
    if (again && ranNoTurn(again)) log(`conflict: the pass ran no turn (${again.startupFailure || again.error || `exit ${again.exitCode ?? again.signal}`}); it counts as not run`);
    else if (again) {
      said = await asked();
      if (said.questions.length) return question(said.questions);
      built = await outbox.result(draft);
    }
  }
  let left = built.problem || failed();
  if (!left && regenerate?.check && draft.generated.length) left = await regenerate.check(draft.generated);
  if (!left) {
    if (built.beside.length) log(`conflict pass: beside the conflicted files, the merge changes ${conflictFiles(built.beside)}`);
    if (advice()) log(`conflict pass: the merge goes out as the pass left it: ${advice()}`);
    return "";
  }
  return stop(`the conflict with \`${defaultBranch}\` at ${draft.onto.slice(0, 7)} in ${conflictFiles(draftFiles(draft))} was not resolved: ${left}; nothing of it was pushed`, undefined, "the PR's branch is as it was and the next stage merges again");
}

/**
 * #1353: before a pass on a red PR `prNumber`'s required checks found on head `red`, whether GitHub's merge of that head
 * (outbox.mjs testedBase) is with a default-branch commit the branch lacks, so the files the red concerns may be missing
 * from the checkout: that {onto, held}, else null. With `refresh`, the default branch is then fetched again (outbox.mjs
 * refresh), so the update after it (outbox.mjs update) brings in at least that commit. One that cannot be read or
 * fetched owes nothing; an outage or a usage limit met on the way ends the stage as anywhere else.
 */
export async function testedBaseOwed({ outbox, prNumber, red, refresh = true }) {
  if (!prNumber || !red || !outbox?.testedBase) return null;
  try {
    const tested = await outbox.testedBase(prNumber, red);
    if (!tested || tested.held) return null;
    if (refresh) await outbox.refresh();
    return tested;
  } catch (e) {
    return unread(e, `GitHub's merge of PR #${prNumber}'s head, or the default branch, could not be read`);
  }
}

/** A read testedBaseOwed or updateToTested could not make: null, logged; an outage or a usage limit is thrown on. */
function unread(e, what) {
  if (unreachable(e) || e?.code === USAGE_LIMIT) throw e;
  log(`${what}: ${String(e?.message || e).slice(0, 160)}`);
  return null;
}

/**
 * #1353: the red handed a fix pass (session.mjs redShape `shape`) once Pendulum's update before the pass moved the
 * branch to `head`. The red is taken to stand on that head: it holds the default branch the checks ran on, though it
 * may hold a newer one too (refresh fetches the default branch as it is now, and GitHub's merge may already be newer
 * than the checks' run). So a pass that commits nothing leaves the red's head as it was handed (fix-progress.mjs
 * "committed nothing", the rerun and fresh-pass path), unless the checks on that head fail otherwise (sameFailedChecks),
 * and a pass that does is judged on its own commits alone, never the default branch's the update brought in.
 */
export const redOnUpdate = (shape, head) => (shape && head ? { ...shape, head } : shape);

/**
 * #1353: whether the failed check runs on the updated head (`after`, awaitChecks `failedRuns`) are the checks the red
 * handed the fix pass failed (`before`), by name: the same red, else a new one the update's own default branch brought.
 */
export function sameFailedChecks(before, after) {
  const names = (runs) => [...new Set((runs || []).map((r) => r?.name).filter(Boolean))].sort();
  const [a, b] = [names(before), names(after)];
  return a.length > 0 && a.length === b.length && a.every((n, i) => n === b[i]);
}

/** The outbox's refusal for decideExit. A conflict that stopped the push goes through unresolved instead. */
export function pushFields(outbox, unresolved = "") {
  if (!outbox.failed) return {};
  if (unresolved) return { unresolvedCause: outbox.errorCause };
  return { pushRejected: outbox.error, pushCause: outbox.errorCause, lfsRefused: outbox.lfsRefused, lfsQuota: outbox.errorKind === "lfs-quota" };
}

/** Push a clean mirror update before a pass. Move the checkout, including LFS, only to the head the push confirmed. */
export async function pushUpdate(outbox, { sha, how }, onto) {
  if (!(await outbox.push({ sha }))) return { refused: outbox.error };
  const head = outbox.head || sha;
  const moved = await outbox.putOnFromMirror("rebased", head);
  if (moved.code !== 0) throw commandFailed("the checkout could not be put on the updated branch", { code: moved.code, stderr: moved.error, mounts: moved.mounts });
  if (moved.warning) log(`warning: ${moved.warning}`);
  return { updated: { sha: head, how, onto, took: outbox.took ?? null } };
}

/**
 * #1353: a validation fix pass's update when its red ran on a newer default branch (testedBaseOwed): the branch brought
 * up to date as an answer pass's is (outbox.mjs update, pushed, the checkout put on it), so the pass runs on what the
 * checks ran on. {} when none is owed; {dirty} when the checkout holds uncommitted changes to tracked files, or an
 * untracked file at a path the update adds, which moving it would discard (the pass then runs as before); {updated: {sha, how, onto, took}}, `took` the person's push the update
 * met (outbox.mjs push, #1348), which the checkout is on instead, the update not pushed; {conflict: draft, onto} when the
 * update conflicts, handed to the stage like a conflict on the PR; {refused} when the push was refused.
 */
export async function updateToTested({ outbox, prNumber, red, resolveConflicts = false, mergeOnly = false }) {
  const tested = await testedBaseOwed({ outbox, prNumber, red, refresh: false });
  if (!tested) return {};
  const dirty = await trackedChanges(outbox);
  if (dirty) return { dirty, onto: tested.onto };
  if ((await outbox.refresh().then(() => true, (e) => unread(e, "the default branch could not be fetched again"))) === null) return {};
  const up = await outbox.update(outbox.author, { mergeOnly });
  if (!up.sha || (resolveConflicts && up.draft?.stages.size)) return { conflict: up.draft, onto: tested.onto };
  // An untracked file the checkout holds at a path the update adds (a pass's own, the files #1353 is about) would be
  // overwritten by the checkout's move: the update is not pushed, and the pass runs as before.
  const clash = await outbox.untrackedAdded(up.sha);
  if (clash.length) return { dirty: `the checkout holds untracked ${clash.length > 1 ? "files" : "a file"} at ${conflictFiles(clash)}, which the default branch adds`, onto: tested.onto };
  return pushUpdate(outbox, up, tested.onto);
}

async function trackedChanges(outbox) {
  const status = await outbox.agentGit(["status", "--porcelain", "--untracked-files=no"]).catch((e) => ({ code: null, stderr: String(e?.message || e) }));
  if (status.code !== 0) return `git status failed in the checkout (${String(status.stderr || status.code).trim().slice(0, 120)})`;
  return String(status.stdout).trim() ? "the checkout holds uncommitted changes to tracked files" : "";
}

export async function recordConflict({ repo, issue, token }, number, rebase, defaultBranch, draft, write) {
  rebase.base = draft.onto;
  rebase.onto = { from: draft.from, base: draft.onto, files: [...draft.stages.keys()] };
  rebase.resolutions += 1;
  log(`resolution ${rebase.resolutions} onto ${defaultBranch}@${draft.onto}`);
  const line = ontoRecord(issue, { ...rebase.onto, defaultBranch, at: new Date(githubNow()).toISOString() });
  await write(repo, number, issue, line, token).catch((e) => log(`rebase record: ${String(e.message).slice(0, 120)}`));
}

export async function checkoutDraft(outbox, defaultBranch, draft) {
  const on = await outbox.putOnDraft(draft);
  if (on.code !== 0) throw commandFailed(`the checkout could not be put on Pendulum's draft merge of ${defaultBranch}`, { code: on.code, stderr: on.error, mounts: on.mounts });
  if (on.warning) log(`warning: ${on.warning}`);
}

/** A stage owns the checkout until this update has stopped or installed the new head. */
export async function mergeUpdate(job, number, { outbox, defaultBranch, rebase, protectedConflict, takeRebase }, on, up) {
  if (await protectedConflict(up.draft)) return { finished: true };
  on.reset();
  rebase.validating = up.draft.stages.size > 0;
  try {
    if (!up.draft.stages.size) {
      rebase.base = up.draft.onto;
      if (!(await takeRebase(up))) return { finished: true };
    } else {
      await recordConflict(job, number, rebase, defaultBranch, up.draft, on.recordOnPr);
      on.beforeDraft?.();
      await checkoutDraft(outbox, defaultBranch, up.draft);
      const cap = on.stopped();
      if (cap) return { mergeStopped: true, harness: cap };
      const unresolved = await on.resolve(up.draft);
      if (await on.blockedOnMerge?.()) return { finished: true };
      if (unresolved || !(await outbox.push())) return { mergeStopped: true, unresolved };
    }
    const harness = on.stopped();
    if (harness) return { mergeStopped: true, harness };
    if (!(await on.installOnMerge())) return { finished: true };
    return { resolved: true };
  } finally {
    rebase.validating = false;
  }
}

/**
 * Whether the PR conflicts at `sha` as GitHub says it (conflictsAt), unless this stage's mirror merged that head with the
 * default branch where it still is (conflictUpdate): GitHub's reading is then an old one. The PR's own `base.sha` does not
 * follow the default branch, so the branch itself is asked.
 */
export async function conflictNow(pr, sha, outbox) {
  if (!conflictsAt(pr, sha)) return false;
  const checked = outbox?.checkedMerge;
  return checked?.head !== sha || (await outbox.baseNow()) !== checked.base;
}

/**
 * A clean update can wait for the next push (skipped). A base the branch already holds needs no update
 * (current). Remember either finding for this head and base so a stale PR read cannot keep interrupting checks.
 * A required update cannot wait for the dispatcher. Return its refusal to the stage.
 */
export async function conflictUpdate(outbox, { draft, last, beforePass = false, required = false }) {
  const decline = (why) => required ? { refused: `Cannot merge ${outbox.defaultBranch} because ${why}` } : null;
  const head = outbox.expected();
  const changed = (await outbox.passRefs()).head !== head;
  if (draft && draft.from !== head) draft = null;
  if (changed && required) return decline("the checkout is not on the pushed head");
  if (beforePass && changed && !draft) return { skipped: true };
  const base = draft?.onto ?? await outbox.refresh();
  if (!(await outbox.updateOwed())) {
    outbox.checkedMerge = { head, base };
    return required ? decline("the branch is already up to date") : { current: true };
  }
  // Another push can replace the merge this stage made of the same base: a second pass on it cannot make progress.
  if (base === last) return decline("the branch was pushed again without the merge this stage made");
  if (await outbox.carried()) return decline("the branch still holds another pull request's commits");
  const up = draft ? { draft } : await outbox.update(outbox.author, { mergeOnly: true });
  const target = up.sha || up.draft.sha;
  const dirty = changed || await trackedChanges(outbox);
  const clash = !dirty && target ? await outbox.untrackedAdded(target) : [];
  if (dirty || clash.length) {
    if (required || up.draft.stages.size) return decline(dirty || `it would overwrite untracked files at ${conflictFiles(clash)}`);
    outbox.checkedMerge = { head, base };
    return { skipped: true };
  }
  return up;
}

/** Keep a completed validation on an unchanged head. An interrupted one still owes its checks. */
export async function validationConflict(validation, onConflict) {
  const result = await onConflict?.(validation.draft);
  const completed = validation.green || validation.handedOff;
  if (result?.current || result?.skipped) return completed ? null : { retry: true };
  if (!result && completed) Object.assign(validation, { green: false, handedOff: null, conflict: true, commandsGreen: true });
  return result;
}
