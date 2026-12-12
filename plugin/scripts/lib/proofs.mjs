// Where each acceptance entry is proved (#1107). The plan stage states it in plan.json's `proofs`, once per entry, as
// structure (ledger.mjs parsePlan reads the shape; revise keeps it on the plan ledger): a command Pendulum runs on the
// pushed head, a required check, the PR's diff, a maintainer decision that places the proof elsewhere, a run only
// after the merge, or a change on a protected path. Pendulum checks each against what a stage of this repository runs
// (its validation commands on this route, its required checks, its protected paths) and the entries a maintainer
// decision answered: an entry the stage cannot prove is a Question on the issue at the plan, before any code, never a
// Block after the work (logic.mjs unprovenBlocked stays the backstop at delivery). Its answer is judged by the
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
 *  - check: `check`, a required check on the PR's head;
 *  - diff: the PR's diff itself shows it (a document, a file's contents), read by the reviewer;
 *  - decision: `decision`, the key of the maintainer decision the task card names for the entry, which answered
 *    Pendulum's Question about it;
 *  - after-merge: its proof runs only after the merge (a run on the default branch, a deploy);
 *  - handover: its proof needs a change on `paths`, which Pendulum hands over rather than pushes.
 */
export const PROOF_BY = Object.freeze(["command", "check", "diff", "decision", "after-merge", "handover"]);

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

/**
 * Why a stage with `facts` (proofFacts) cannot prove an entry by `proof` (one of plan.json's, as parsePlan reads it),
 * or null when it can: `{why, paths?}`, `why` the proof's `by`. An entry a maintainer decision answered (`decided`) is
 * proved where that decision says, whatever `by` the plan wrote; a `decision` proof of any other entry proves nothing,
 * whichever comment it cites, since only the plan-answer check's judgment records an answer. A command or check not
 * among the facts', a run after the merge, and a hand-over of a protected path are not provable here; a hand-over
 * naming no protected path is no hand-over (the PR carries those files), so it stops nothing.
 */
export function unprovableWhy(proof, facts) {
  if ((facts.decided || []).some((d) => entryKey(d.entry) === entryKey(proof.entry))) return null;
  if (proof.by === "command") return facts.commands.includes(proof.command) ? null : { why: "command" };
  if (proof.by === "check") return facts.checks.includes(proof.check) ? null : { why: "check" };
  if (proof.by === "decision" || proof.by === "after-merge") return { why: proof.by };
  if (proof.by === "handover") {
    const paths = protectedTouched(proof.paths || [], facts.protectedList);
    return paths.length ? { why: "handover", paths } : null;
  }
  return null;
}

/**
 * The acceptance entries (`entries`, logic.mjs acceptanceEntries) a plan (`plan`, plan.json's `{items, proofs}` as
 * ledger.mjs planProofsIn reads it, each proof naming its entry by its id: logic.mjs entryKey) leaves to this stage and
 * states a proof of that the stage cannot prove (unprovableWhy), in the issue's order: `[{entry, text, proof, why,
 * paths?}]`. Only an entry a plan item not yet `done` serves is this stage's: one only merged parts serve is delivered.
 * A proof naming no entry of the issue, and an entry with no proof yet (a plan still being written; the exit's ledger
 * check requires one), stop nothing.
 */
export function unprovable(plan, entries, facts) {
  const open = new Set((plan?.items || []).filter((i) => !i.done).flatMap((i) => i.acceptance || []).map(entryKey));
  const out = [];
  for (const e of entries || []) {
    if (!open.has(entryKey(e.id))) continue;
    const proof = (plan?.proofs || []).find((p) => entryKey(p.entry) === entryKey(e.id));
    const why = proof ? unprovableWhy(proof, facts) : null;
    if (why) out.push({ entry: e.id, text: e.text, proof, ...why });
  }
  return out;
}

/**
 * The plan-time Question for the entries `list` (unprovable's), or "": Pendulum's own line, naming each entry by its id
 * and the start of its text with why this stage cannot run its proof, from the proof's structure and `facts`, then the
 * ways on: rewrite the entry and resume through Draft, have a required check run its proof, or answer where its proof
 * is accepted (a maintainer decision the next plan names as the entry's `decision` proof).
 */
export function proofQuestion(list, facts) {
  if (!list?.length) return "";
  const tick = (s) => `\`${clip(String(s).replace(/`/g, "'"), NAMED_CLIP)}\``;
  const ticks = (xs) => xs.map(tick).join(", ");
  const why = {
    command: (u) => `its proof is the command ${tick(u.proof.command)}, which Pendulum does not run here (${facts.commands.length ? `it runs ${ticks(facts.commands)}` : facts.checks.length ? `it runs no command: the required checks, ${ticks(facts.checks)}, are its validation` : "this repository lists no validation command or required check"})`,
    check: (u) => `its proof is the check ${tick(u.proof.check)}, which is not a required check here (${facts.checks.length ? `they are ${ticks(facts.checks)}` : "there are none"})`,
    decision: (u) => `its proof cites decision ${tick(u.proof.decision)}, but no answer to Pendulum's Question about this entry is recorded`,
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
 * The entries a plan the exit's one re-ask made stand (ledger.mjs planExitAsked: `reasked`, its `end` with no fault)
 * leaves unprovable (unprovable, on `plan` as planProofsIn reads it): its proofs were written after the plan-time
 * check, so they are checked once more here; [] when the re-ask did not run or the plan still cannot stand.
 */
export const reaskedUnprovable = ({ reasked, end, plan, entries, facts }) => (reasked && end && !end.fault ? unprovable(plan, entries, facts) : []);

/**
 * The exit a plan the re-ask made stand turns `decision` (decideExit's) into when it leaves entries unprovable (`late`,
 * reaskedUnprovable's), or null to keep it: the plan-time Question, asked on the issue. A Block stands, unless it is
 * only the unproven-entry hold (logic.mjs unprovenBlocked, its `unprovenEntries`) on entries all among `late`: those
 * are the Question's. A question the harness asked itself is kept beside it, the reasons joined as the plan-time path
 * joins them.
 */
export function lateQuestion(decision, late, facts) {
  if (!late?.length) return null;
  const keys = new Set(late.map((u) => entryKey(u.entry)));
  const held = decision.unprovenEntries ?? [];
  if (decision.exit === "blocked" && !(held.length && held.every((e) => keys.has(entryKey(e))))) return null;
  return { exit: "question", reason: [decision.exit === "question" ? decision.reason : "", proofQuestion(late, facts)].filter(Boolean).join("; ") };
}

/** The plan-time Question for a plan (planProofsIn) against the issue's `entries` and `facts`, or "": every route asks it so. */
export const planQuestion = (plan, entries, facts) => proofQuestion(unprovable(plan, entries, facts), facts);

/**
 * The task card's line on what proves an entry here (proofFacts): the commands Pendulum runs, the required checks, and
 * the entries a maintainer decision answered, each with that decision's key.
 */
export function proofsNote(facts) {
  const list = (xs) => xs.map((x) => `\`${x}\``).join(", ");
  const commands = facts.commands.length ? `Validation commands Pendulum runs on the pushed head here: ${list(facts.commands)}.` : facts.checks.length ? "Pendulum runs no validation command here: the required checks are its validation." : "This repository lists no validation command.";
  const decided = facts.decided?.length ? ` A maintainer decision answered where these entries are proved: ${facts.decided.map((d) => `${d.entry} (decision \`${d.decision}\`)`).join(", ")}; state each as \`"by": "decision"\` with that key, and prove it as the decision says.` : "";
  return `${commands} Required checks: ${facts.checks.length ? list(facts.checks) : "none"}.${decided}`;
}

/**
 * The issue's `entries` whose plan-time Question the plan-answer check found answered (`answered`, judgedAnswers' Map
 * of asked key to the answering decision's key): `[{entry, decision}]`, as proofFacts takes them.
 */
export const decidedEntries = (answered, entries) => (entries || []).filter((e) => answered?.has(askKey(e))).map((e) => ({ entry: e.id, decision: answered.get(askKey(e)) }));
