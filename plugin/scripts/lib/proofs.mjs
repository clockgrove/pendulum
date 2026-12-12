// Where each acceptance entry is proved (#1107). The plan stage states it in plan.json's `proofs`, once per entry, as
// structure (ledger.mjs parsePlan reads the shape; revise keeps it on the plan ledger): a command Pendulum runs on the
// pushed head, a required check, the PR's diff, a maintainer decision that places the proof elsewhere, a run only
// after the merge, or a change on a protected path. Pendulum checks each against what a stage of this repository runs
// (its validation commands on this route, its required checks, its protected paths, the decisions recorded on the
// Objective): an entry the stage cannot prove is a Question on the issue at the plan, before any code, never a Block
// after the work (logic.mjs unprovenBlocked stays the backstop at delivery). Whether a stated proof is faithful to the
// entry's words is the reviewer's to judge; nothing here reads them. Pure: no read, no write.
import { clip, commandText, entryKey, protectedTouched } from "./logic.mjs";
import { noDecider } from "./one-repo.mjs";

/**
 * The key a plan-time Question about an entry is recorded under (logic.mjs planAskedMarker, lower-cased as planAskedOf
 * reads it) beside the repositories one-repo.mjs asks about, and its answer is judged under (plan-answer.mjs
 * judgedAnswers). No repository name has a colon.
 */
export const askKey = (id) => `entry:${entryKey(id)}`.toLowerCase();

/** Pendulum's question about one entry, as the plan-answer check is given it: the entry, and the ways on. */
export const entryQuestion = (entry) => `no stage here can prove acceptance entry ${entry.id} ("${clip(entry.text, NAMED_CLIP)}") as its plan states the proof; rewrite the entry so its pull request can prove it, or answer in a comment where its proof is accepted (after the merge, by hand, or not at all)`;

/**
 * How an entry is proved, as plan.json's `by` names it:
 *  - command: `command`, one of the validation commands Pendulum runs on the pushed head here, exactly as the task card
 *    lists it, with `args` selecting the test;
 *  - check: `check`, a required check on the PR's head;
 *  - diff: the PR's diff itself shows it (a document, a file's contents), read by the reviewer;
 *  - decision: `decision`, the key of a maintainer decision (decisions.md) that accepts the entry's proof elsewhere;
 *  - after-merge: its proof runs only after the merge (a run on the default branch, a deploy);
 *  - handover: its proof needs a change on `paths`, which Pendulum hands over rather than pushes.
 */
export const PROOF_BY = Object.freeze(["command", "check", "diff", "decision", "after-merge", "handover"]);

/**
 * What a stage of this repository runs to prove an entry, from its settings: `commands`, the validation commands
 * Pendulum itself runs on the pushed head (`validation`, the route's list, `serial:` marks off), none where the required
 * checks are the validation (`ciChecks` set on a backend whose gate runs no command beside them, `withChecks` false:
 * backend.mjs gate); `checks`, the required checks; `decisions`, the keys of the maintainer decisions recorded on the
 * Objective (logic.mjs maintainerDecisions); `protectedList`, the protected paths; `decided`, the entries whose
 * plan-time Question a maintainer decision answered (`[{entry, decision}]`, plan-answer.mjs judgedAnswers, as
 * decidedEntries reads it); `off`, why no decision model can judge a reply (openPlanAnswerCheck's), or null. On the local route the validation
 * commands are those its sandbox runs (PENDULUM_LOCAL_VALIDATION), and serve starts no work stage while the sandbox
 * probe of the current settings has found a gap in them (probe.mjs probeHold), so a command listed here is one the
 * sandbox runs.
 */
export function proofFacts({ validation = [], ciChecks = [], withChecks = false, decisions = [], protectedList = [], decided = [], off = null } = {}) {
  // As plan.json's text is read (ledger.mjs parsePlan): white space collapsed.
  const plain = (c) => String(c).replace(/\s+/g, " ").trim();
  const checks = (ciChecks || []).map(plain).filter(Boolean);
  const commands = checks.length && !withChecks ? [] : (validation || []).map((c) => plain(commandText(c))).filter(Boolean);
  return { commands, checks, decisions: (decisions || []).map((d) => d?.key).filter(Boolean), protectedList: protectedList || [], decided: decided || [], off };
}

/**
 * Why a stage with `facts` (proofFacts) cannot prove an entry by `proof` (one of plan.json's, as parsePlan reads it),
 * or null when it can: `{why, paths?}`, `why` the proof's `by`. An entry a maintainer decision answered (`decided`) is
 * proved where that decision says, whatever `by` the plan wrote. Otherwise a command or check not among the facts', a decision no
 * maintainer recorded, a run after the merge, and a hand-over of a protected path are not provable here; a hand-over
 * naming no protected path is no hand-over (the PR carries those files), so it stops nothing.
 */
export function unprovableWhy(proof, facts) {
  if ((facts.decided || []).some((d) => entryKey(d.entry) === entryKey(proof.entry))) return null;
  if (proof.by === "command") return facts.commands.includes(proof.command) ? null : { why: "command" };
  if (proof.by === "check") return facts.checks.includes(proof.check) ? null : { why: "check" };
  if (proof.by === "decision") return facts.decisions.includes(proof.decision) ? null : { why: "decision" };
  if (proof.by === "after-merge") return { why: "after-merge" };
  if (proof.by === "handover") {
    const paths = protectedTouched(proof.paths || [], facts.protectedList);
    return paths.length ? { why: "handover", paths } : null;
  }
  return null;
}

/**
 * The acceptance entries (`entries`, logic.mjs acceptanceEntries) whose stated proof (`proofs`, plan.json's as
 * ledger.mjs proofsIn reads them, each naming its entry by its id: logic.mjs entryKey) the stage cannot prove
 * (unprovableWhy), in the issue's order: `[{entry, text, proof, why, paths?}]`. A proof naming no entry of the issue,
 * and an entry with no proof yet (a plan still being written; the exit's ledger check requires one), stop nothing.
 */
export function unprovable(proofs, entries, facts) {
  const out = [];
  for (const e of entries || []) {
    const proof = (proofs || []).find((p) => entryKey(p.entry) === entryKey(e.id));
    const why = proof ? unprovableWhy(proof, facts) : null;
    if (why) out.push({ entry: e.id, text: e.text, proof, ...why });
  }
  return out;
}

/** How many unprovable entries a Question names before "and N more", each clipped to NAMED_CLIP, so it fits a notice (applyExit's 2000 characters). */
const NAMED = 3;
const NAMED_CLIP = 100;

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
    decision: (u) => `its proof cites decision ${tick(u.proof.decision)}, which is no maintainer decision on this Objective`,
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

/** The plan-time Question for a plan's `proofs` (proofsIn) against the issue's `entries` and `facts`, or "": every route asks it so. */
export const planQuestion = (proofs, entries, facts) => proofQuestion(unprovable(proofs, entries, facts), facts);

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
export const decidedEntries = (answered, entries) => (entries || []).filter((e) => answered?.has(askKey(e.id))).map((e) => ({ entry: e.id, decision: answered.get(askKey(e.id)) }));
