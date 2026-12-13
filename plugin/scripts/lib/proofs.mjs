// Where each acceptance entry is proved (#1107). The plan stage states it in plan.json's `proofs`, once per entry, as
// structure (ledger.mjs parsePlan reads the shape; revise keeps it on the plan ledger): a command Pendulum runs on the
// pushed head, a required check, the PR's diff, a maintainer decision that places the proof elsewhere, a run only
// after the merge, a change on a protected path, or a command no stage here runs. A proof names only what this stage
// runs, as the task card lists it (#1136): a `command` one of its validation commands, a `check` one of its required
// checks, a `decision` one a maintainer made about that entry. One that names anything else is the plan's own wording,
// put back to the agent with these facts at its exit (misnamed, ledger.mjs planExit), never a Question. Only an entry
// no stage here can prove whatever the plan says (after the merge, a hand-over of a protected path, or a command the
// plan states no listed command or check runs) is a Question on the issue at the plan, before any code, never a Block
// after the work (logic.mjs unprovenBlocked stays the backstop at delivery). Its answer is judged by the
// plan-answer check (plan-answer.mjs), as a repository's is. Whether a stated proof is faithful to the entry's words is
// the reviewer's to judge; nothing here reads them. Pure: no read, no write.
import { createHash } from "node:crypto";
import { clip, commandText, entryKey, entryLabel, protectedTouched } from "./logic.mjs";
import { noDecider } from "./one-repo.mjs";

/** How many unprovable entries a Question names before "and N more", each clipped to NAMED_CLIP, so it fits a notice (applyExit's 2000 characters). */
const NAMED = 3;
const NAMED_CLIP = 100;

/**
 * The key a plan-time Question about an entry is recorded under (logic.mjs planAskedMarker and planDecidedMarker)
 * beside the repositories one-repo.mjs asks about, and its answer is judged under (plan-answer.mjs judgedAnswers): the
 * entry's words after its label (logic.mjs entryLabel), hashed with white space collapsed, never its id or label. An
 * unlabelled entry's id is its place in the list, so an edit that moves or relabels it keeps its answer, and an entry
 * new to that place or reworded has none; two entries of the same words share one. No repository name has a colon.
 */
export const askKey = (entry) => `entry:${createHash("sha256").update(entryLabel(entry?.text).words.replace(/\s+/g, " ")).digest("hex").slice(0, 16)}`;

/** Pendulum's question about one entry, as the plan-answer check is given it: the entry, and the ways on. */
export const entryQuestion = (entry) => `no stage here can prove acceptance entry ${entry.id} ("${clip(entry.text, NAMED_CLIP)}") as its plan states the proof; rewrite the entry so its pull request can prove it, or answer in a comment where its proof is accepted (after the merge, by hand, or not at all)`;

/**
 * How an entry is proved, as plan.json's `by` names it:
 *  - command: `command`, one of the validation commands Pendulum runs on the pushed head here, exactly as the task card
 *    lists it;
 *  - check: `check`, one of the required checks on the PR's head, exactly as the task card lists it;
 *  - diff: the PR's diff itself shows it (a document, a file's contents), read by the reviewer;
 *  - decision: `decision`, the key of the maintainer decision the task card names for the entry, which answered
 *    Pendulum's Question about it;
 *  - after-merge: its proof runs only after the merge (a run on the default branch, a deploy);
 *  - handover: its proof needs a change on `paths`, which Pendulum hands over rather than pushes;
 *  - unrun: `command` proves it, and the plan states that no command or check the task card lists runs it.
 */
export const PROOF_BY = Object.freeze(["command", "check", "diff", "decision", "after-merge", "handover", "unrun"]);

/**
 * What a stage of this repository runs to prove an entry, from its settings: `commands`, the validation commands
 * Pendulum itself runs on the pushed head (`validation`, the route's list, `serial:` marks off), none where the required
 * checks are the validation (`ciChecks` set on a backend whose gate runs no command beside them, `withChecks` false:
 * backend.mjs gate); `checks`, the required checks; `protectedList`, the protected paths; `decided`, the entries whose
 * plan-time Question a maintainer decision answered (`[{entry, decision}]`, plan-answer.mjs judgedAnswers, as
 * decidedEntries reads it); `off`, why no decision model can judge a reply (openPlanAnswerCheck's), or null. On the
 * local route the validation commands are those its sandbox runs (PENDULUM_LOCAL_VALIDATION), and serve starts no work
 * stage while the sandbox probe of the current settings has found a gap in them (probe.mjs probeHold), so a command
 * listed here is one the sandbox runs.
 */
export function proofFacts({ validation = [], ciChecks = [], withChecks = false, protectedList = [], decided = [], off = null } = {}) {
  // As plan.json's text is read (ledger.mjs parsePlan): white space collapsed.
  const plain = (c) => String(c).replace(/\s+/g, " ").trim();
  const checks = (ciChecks || []).map(plain).filter(Boolean);
  const commands = checks.length && !withChecks ? [] : (validation || []).map((c) => plain(commandText(c))).filter(Boolean);
  return { commands, checks, protectedList: protectedList || [], decided: decided || [], off };
}

/** Whether a maintainer decision answered where `proof`'s entry is proved (`facts.decided`): it is proved there, whatever `by` the plan wrote. */
const decidedOf = (proof, facts) => (facts.decided || []).some((d) => entryKey(d.entry) === entryKey(proof.entry));

/**
 * Why `proof` (one of plan.json's, as parsePlan reads it) names what a stage with `facts` (proofFacts) does not run,
 * though the plan could name it so, or null: its `by`. A command not among the facts' commands, a check not among its
 * required checks, a `decision` for an entry no maintainer decision answered (only the plan-answer check's judgment
 * records one, whichever comment it cites), and an `unrun` command Pendulum runs here. The plan's wording, never the
 * issue's: put back to the agent (ledger.mjs planExit), never a Question. An entry a decision answered names nothing amiss.
 */
export function misnamedWhy(proof, facts) {
  if (decidedOf(proof, facts)) return null;
  if (proof.by === "command") return facts.commands.includes(proof.command) ? null : "command";
  if (proof.by === "check") return facts.checks.includes(proof.check) ? null : "check";
  if (proof.by === "decision") return "decision";
  if (proof.by === "unrun") return facts.commands.includes(proof.command) ? "unrun" : null;
  return null;
}

/**
 * Why no stage with `facts` (proofFacts) can prove an entry by `proof`, whatever its plan says, or null: `{why, paths?}`,
 * `why` the proof's `by`. A run only after the merge, a hand-over of a protected path, and a command the plan states no
 * listed command or check runs (`unrun`). A hand-over naming no protected path is no hand-over (the PR carries those
 * files), so it stops nothing; a proof misnamedWhy puts back to the agent is no Question; an entry a maintainer decision
 * answered (`decided`) is proved where that decision says.
 */
export function unprovableWhy(proof, facts) {
  if (decidedOf(proof, facts) || misnamedWhy(proof, facts)) return null;
  if (proof.by === "after-merge" || proof.by === "unrun") return { why: proof.by };
  if (proof.by === "handover") {
    const paths = protectedTouched(proof.paths || [], facts.protectedList);
    return paths.length ? { why: "handover", paths } : null;
  }
  return null;
}

/**
 * Each acceptance entry of `entries` (logic.mjs acceptanceEntries) this stage proves, with the proof `plan` (plan.json's
 * `{items, proofs}`, as ledger.mjs planProofsIn reads it, each proof naming its entry by its id: logic.mjs entryKey)
 * states for it, in the issue's order: `[{entry, proof}]`. Only an entry a plan item not yet `done` serves is this
 * stage's: one only merged parts serve is delivered. A proof naming no entry of the issue, and an entry with no proof
 * yet (a plan still being written; the exit's ledger check requires one), are left out.
 */
function stated(plan, entries) {
  const open = new Set((plan?.items || []).filter((i) => !i.done).flatMap((i) => i.acceptance || []).map(entryKey));
  return (entries || []).filter((e) => open.has(entryKey(e.id))).flatMap((e) => {
    const proof = (plan?.proofs || []).find((p) => entryKey(p.entry) === entryKey(e.id));
    return proof ? [{ entry: e, proof }] : [];
  });
}

/**
 * The entries this stage proves (stated) whose proof no stage here can run whatever the plan says (unprovableWhy):
 * `[{entry, text, proof, why, paths?}]`, the plan-time Question's.
 */
export const unprovable = (plan, entries, facts) =>
  stated(plan, entries).flatMap(({ entry, proof }) => {
    const why = unprovableWhy(proof, facts);
    return why ? [{ entry: entry.id, text: entry.text, proof, ...why }] : [];
  });

/** The entries this stage proves (stated) whose proof names what it does not run (misnamedWhy): `[{entry, proof, why}]`. */
export const misnamed = (plan, entries, facts) =>
  stated(plan, entries).flatMap(({ entry, proof }) => {
    const why = misnamedWhy(proof, facts);
    return why ? [{ entry: entry.id, proof, why }] : [];
  });

const tick = (x) => `\`${clip(String(x).replace(/`/g, "'"), NAMED_CLIP)}\``;
const ticks = (xs) => xs.map(tick).join(", ");

/** Each of `xs` in backticks, whole: the task card and the agent name them exactly so. */
const whole = (xs) => xs.map((x) => `\`${x}\``).join(", ");

/**
 * The contract of a proof here (#1136), from `facts` (proofFacts): the only commands and checks a proof names, exactly
 * as written, and `unrun` for an entry none of them proves; its last sentence has no full stop. The task card states it
 * where the plan is written (proofsNote), and a misnamed proof is put back to the agent with it (misnamedText).
 */
export function proofRule(facts) {
  const commands = facts.commands.length ? `a \`"by": "command"\` proof names one of ${whole(facts.commands)}` : `no proof is \`"by": "command"\` (${facts.checks.length ? "Pendulum runs no command here: the required checks are its validation" : "this repository lists no validation command"})`;
  const checks = facts.checks.length ? `a \`"by": "check"\` proof names one of the required checks ${whole(facts.checks)}` : `no proof is \`"by": "check"\` (there is no required check)`;
  return `Here ${commands}, and ${checks}, exactly as written: these are the only commands and checks a proof names. An entry one of them proves (a required check whose job runs the test command the entry names, say) is proved by it; an entry none of them proves is \`"by": "unrun"\` with \`"command"\`, the command that proves it, and Pendulum asks a person about it`;
}

/**
 * Why a plan's proofs (`list`, misnamed's) cannot stand, for the agent to fix them (ledger.mjs planExit's fault): each
 * entry by its id with what its proof names, then the contract (proofRule).
 */
export function misnamedText(list, facts) {
  const why = {
    command: (u) => `its proof names the command ${tick(u.proof.command)}, not a validation command Pendulum runs here`,
    check: (u) => `its proof names the check ${tick(u.proof.check)}, not a required check here`,
    decision: (u) => `its proof cites decision ${tick(u.proof.decision)}, but no maintainer decision answered Pendulum's Question about this entry`,
    unrun: (u) => `its proof says no stage here runs ${tick(u.proof.command)}, but Pendulum runs it here as a validation command`,
  };
  return `${list.map((u) => `entry ${u.entry}: ${why[u.why](u)}`).join("; ")}. ${proofRule(facts)}`;
}

/**
 * The plan-time Question for the entries `list` (unprovable's), or "": Pendulum's own line, naming each entry by its id
 * and the start of its text with why this stage cannot run its proof, from the proof's structure and `facts`, then the
 * ways on: rewrite the entry and resume through Draft, have a required check run its proof, or answer where its proof
 * is accepted (a maintainer decision the next plan names as the entry's `decision` proof).
 */
export function proofQuestion(list, facts) {
  if (!list?.length) return "";
  const why = {
    unrun: (u) => `its proof is the command ${tick(u.proof.command)}, which its plan states neither Pendulum nor a required check runs here`,
    "after-merge": () => "its proof runs only after the merge",
    handover: (u) => `its proof needs a change on ${ticks(u.paths)}, which Pendulum hands over and never pushes`,
  };
  const one = (u) => `${u.entry} ("${clip(u.text, NAMED_CLIP)}"): ${why[u.why](u)}`;
  const more = list.length > NAMED ? `; and ${list.length - NAMED} more` : "";
  const n = list.length === 1 ? "acceptance entry" : "acceptance entries";
  const each = list.length === 1 ? "the entry" : "each entry";
  const answer = facts.off ? `; ${noDecider(facts.off)}` : ", or answer in a comment where its proof is accepted";
  return `no stage here can prove ${n} ${list.slice(0, NAMED).map(one).join("; ")}${more}. Rewrite ${each} so its pull request can prove it and resume through Draft, or have a required check run its proof (PENDULUM_CI_CHECKS)${answer}`;
}

/**
 * The entries a plan the exit's re-asks made stand (ledger.mjs planExitAsked: `reasked`, its `end` with no fault)
 * leaves unprovable (unprovable, on `plan` as planProofsIn reads it): its proofs were written after the plan-time
 * check, so they are checked once more here; [] when no re-ask ran or the plan still cannot stand.
 */
export const reaskedUnprovable = ({ reasked, end, plan, entries, facts }) => (reasked && end && !end.fault ? unprovable(plan, entries, facts) : []);

/**
 * The exit a plan the re-ask made stand turns `decision` (decideExit's) into when it leaves entries unprovable (`late`,
 * reaskedUnprovable's), or null to keep it: the plan-time Question, asked on the issue. A Block stands, unless the
 * entries it holds on (its `unprovenEntries`: logic.mjs unprovenBlocked's hold, or the worker's own Block whose record
 * lists them, #1139) are all among `late`: those are the Question's. A question the harness asked itself is kept beside
 * it, the reasons joined as the plan-time path joins them, and so is the worker's own Block's reason (`ownBlock`), with
 * `ownFix`, the fix its setup cause needs (worker-secrets.mjs missingSecretsFix), which answering the Question leaves
 * undone.
 */
export function lateQuestion(decision, late, facts, ownFix = null) {
  if (!late?.length) return null;
  const keys = new Set(late.map((u) => entryKey(u.entry)));
  const held = decision.unprovenEntries ?? [];
  if (decision.exit === "blocked" && !(held.length && held.every((e) => keys.has(entryKey(e))))) return null;
  const own = decision.exit === "blocked" && decision.ownBlock;
  return { exit: "question", reason: [decision.exit === "question" || own ? decision.reason : "", proofQuestion(late, facts), own ? ownFix : ""].filter(Boolean).join("; ") };
}

/** The plan-time Question for a plan (planProofsIn) against the issue's `entries` and `facts`, or "": every route asks it so. */
export const planQuestion = (plan, entries, facts) => proofQuestion(unprovable(plan, entries, facts), facts);

/**
 * The task card's line on what proves an entry here (proofFacts), where the plan is written: the contract (proofRule)
 * and the entries a maintainer decision answered, each with that decision's key.
 */
export function proofsNote(facts) {
  const decided = facts.decided?.length ? ` A maintainer decision answered where these entries are proved: ${facts.decided.map((d) => `${d.entry} (decision \`${d.decision}\`)`).join(", ")}; state each as \`"by": "decision"\` with that key, and prove it as the decision says.` : "";
  return `${proofRule(facts)}.${decided}`;
}

/**
 * The issue's `entries` whose plan-time Question the plan-answer check found answered (`answered`, judgedAnswers' Map
 * of asked key to the answering decision's key): `[{entry, decision}]`, as proofFacts takes them.
 */
export const decidedEntries = (answered, entries) => (entries || []).filter((e) => answered?.has(askKey(e))).map((e) => ({ entry: e.id, decision: answered.get(askKey(e)) }));
