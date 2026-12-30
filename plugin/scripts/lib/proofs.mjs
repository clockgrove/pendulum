// Where each acceptance entry is proved (#1107). The plan stage states it in plan.json's `proofs`, once per entry, as
// structure (ledger.mjs parsePlan reads the shape; revise keeps it on the plan ledger): a command Pendulum runs on the
// pushed head, a required check, a command the stage runs itself in its sandbox (#1179), the PR's diff, a maintainer
// decision that places the proof elsewhere, a run only after the merge, the hand-over of a change on a protected path,
// or a command no stage here runs, with what it needs. A proof names only what this stage runs, as the task card lists
// it (#1136): a `command` one of its validation commands, a `check` one of its required checks, a `decision` one a
// maintainer made about that entry. One that names anything else is the plan's own wording, put back to the agent with
// these facts at its exit (misnamed, ledger.mjs planExit), never a Question. A hand-over proves its entry as the diff
// proves a document (#1145): its patch is validated, posted and read by the reviewer, and owed until applied (#1118).
// Only an entry no stage here can prove whatever the plan says (after the merge, or a command the plan states the stage
// cannot run: it needs a handed-over change, a workflow's job, or a host or tool the sandbox cannot reach, or it is not
// on the default branch yet) is a Question on the issue at the plan, before any code, never a Block after the work
// (logic.mjs unprovenBlocked stays the backstop at delivery). Its answer is judged by the plan-answer check
// (plan-answer.mjs), as a repository's is. Whether a stated proof is faithful to the entry's words is the reviewer's to
// judge; nothing here reads them. Pure: no read, no write.
import { createHash } from "node:crypto";
import { sameCommand, splitValidation } from "./inputs.mjs";
import { allowedBy, clip, entryKey, entryLabel } from "./logic.mjs";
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
 *  - stage: `command`, a command the stage itself runs in its sandbox and records the output of (one of the
 *    repository's own scripts, a package script, a single test file), though Pendulum does not run it as validation,
 *    and `hosts`, each host beyond this machine it reaches, `[]` for none (#1189: one the sandbox does not allow makes
 *    it unprovable; #1203: required, so a plan that leaves them out goes back to the agent);
 *    one it then cannot run is `unproven` in its exit record, which holds the delivery (logic.mjs unprovenBlocked);
 *  - diff: the PR's diff itself shows it (a document, a file's contents), read by the reviewer;
 *  - decision: `decision`, the key of the maintainer decision the task card names for the entry, which answered
 *    Pendulum's Question about it;
 *  - after-merge: its proof runs only after the merge (a run on the default branch, a deploy);
 *  - handover: `paths`, the protected paths whose change Pendulum hands over rather than pushes, shows it: the hand-over's
 *    patch, as the diff shows a document;
 *  - unrun: `command` proves it, and the plan states that no stage here can run it: `needs`, one of UNRUN_NEEDS.
 */
export const PROOF_BY = Object.freeze(["command", "check", "stage", "diff", "decision", "after-merge", "handover", "unrun"]);

/**
 * Why no stage here can run an `unrun` proof's command (#1179): `protected-path`, it needs a change on a protected path
 * (a workflow's job) that Pendulum hands over; `unreachable`, a host or tool the stage's sandbox cannot reach;
 * `missing`, the command is not on the default branch yet and this Objective does not add it (`addedBy`, the issue or
 * PR number that adds it, when one does).
 */
export const UNRUN_NEEDS = Object.freeze(["protected-path", "unreachable", "missing"]);

/**
 * The proofs (PROOF_BY) a test of the PR's own may stand behind, each with an optional `test` (#1556): `{command, files,
 * behaviour}`, the focused command that runs that test alone, the files that hold only it and what it needs, and
 * whether the entry asks for behaviour the change adds (`new`: the test fails without the change) or for behaviour that
 * must stay the same (`kept`: it passes with and without it). Pendulum runs it on the starting commit (base-proofs.mjs).
 */
export const TESTED_BY = Object.freeze(["command", "check", "stage"]);
export const TEST_BEHAVIOUR = Object.freeze(["new", "kept"]);

/**
 * What a stage of this repository runs to prove an entry, from its settings: `commands`, the validation commands
 * Pendulum itself runs whole on the pushed head, and `named`, the runners for single tests only. The list of whole
 * commands is empty where required checks are the validation (`ciChecks` set on a backend whose gate runs no command beside them, `withChecks` false:
 * backend.mjs gate); `checks`, the required checks; `decided`, the entries whose
 * plan-time Question a maintainer decision answered (`[{entry, decision}]`, plan-answer.mjs judgedAnswers, as
 * decidedEntries reads it); `off`, why no decision model can judge a reply (openPlanAnswerCheck's), or null; `hosts`, the
 * hosts the stage's sandbox allows (backend `hosts`: the built-in list, the operator's setting and the Objective's host
 * labels), or null where no sandbox of Pendulum's runs the work (a `--here` session) and no host is out of reach;
 * `issue`, the Objective's number, which the plan-time Question names in the hand-over's command. On the
 * local route the validation commands are those its sandbox runs (PENDULUM_LOCAL_VALIDATION), and serve starts no work
 * stage while the sandbox probe of the current settings has found a gap in them (probe.mjs probeHold), so a command
 * listed here is one the sandbox runs.
 */
export function proofFacts({ validation = [], ciChecks = [], withChecks = false, decided = [], off = null, hosts = null, issue = null } = {}) {
  // As plan.json's text is read (ledger.mjs parsePlan): white space collapsed.
  const plain = (c) => String(c).replace(/\s+/g, " ").trim();
  const checks = (ciChecks || []).map(plain).filter(Boolean);
  const { whole, named } = splitValidation(validation);
  const commands = checks.length && !withChecks ? [] : whole.map(sameCommand).filter(Boolean);
  return { commands, named: named.map(plain), checks, decided: decided || [], off, hosts: Array.isArray(hosts) ? hosts : null, issue };
}

/** Whether a maintainer decision answered where `proof`'s entry is proved (`facts.decided`): it is proved there, whatever `by` the plan wrote. */
const decidedOf = (proof, facts) => (facts.decided || []).some((d) => entryKey(d.entry) === entryKey(proof.entry));

/** The starting-commit run takes the test command as written, even on an entry a maintainer answered. */
const bareRunner = (proof, facts) => proof.test && facts.named.includes(sameCommand(proof.test.command)) ? proof.test.command : null;

/**
 * Why `proof` (one of plan.json's, as parsePlan reads it) names what a stage with `facts` (proofFacts) does not run,
 * though the plan could name it so, or null: its `by`. A command not among the facts' commands, a runner reserved for single
 * tests (`named`), a check not among its required checks, a `decision` for an entry no maintainer decision answered (only the plan-answer check's judgment
 * records one, whichever comment it cites), an `unrun` command Pendulum runs here, and a `stage` proof with no `hosts`
 * (`no-hosts`, #1203). The plan's wording, never the
 * issue's: put back to the agent (ledger.mjs planExit), never a Question. A decision settles the proof but cannot make a bare runner a focused test.
 */
export function misnamedWhy(proof, facts) {
  if (bareRunner(proof, facts)) return "named";
  if (decidedOf(proof, facts)) return null;
  if (proof.by === "command") {
    if (facts.commands.includes(proof.command)) return null;
    return facts.named.includes(sameCommand(proof.command)) ? "named" : "command";
  }
  if (proof.by === "check") return facts.checks.includes(proof.check) ? null : "check";
  if (proof.by === "decision") return "decision";
  if (proof.by === "unrun") return facts.commands.includes(proof.command) ? "unrun" : null;
  // #1203: a stage proof states its hosts, `[]` for none; one left out is never read as reaching no host.
  if (proof.by === "stage") return Array.isArray(proof.hosts) ? null : "no-hosts";
  return null;
}

/** The hosts a `stage` proof's command reaches (`proof.hosts`) that the sandbox of a stage with `facts` does not allow. */
const outOfReach = (proof, facts) => (proof.by === "stage" && facts.hosts ? (proof.hosts || []).filter((h) => !allowedBy(h, facts.hosts)) : []);

/**
 * Why no stage with `facts` (proofFacts) can prove an entry by `proof`, whatever its plan says, or null: `{why}`, the
 * proof's `by`. A run only after the merge, and a command the plan states the stage cannot run (`unrun`); a command the
 * stage runs itself (`stage`) is no Question, unless it reaches a host the stage's sandbox does not allow (#1189):
 * `{why: "hosts", hosts}`, those hosts, decided from the plan's `hosts` and the allow list, never from the command's words.
 * A hand-over stops nothing (#1145): the work runs and its patch, validated with the change applied, posted and read by
 * the reviewer, proves the entry as the diff does; a proof that needs the handed-over change to run is stated as one of
 * the two. A proof misnamedWhy puts back to the agent is no Question; an entry a maintainer decision answered
 * (`decided`) is proved where that decision says.
 */
export function unprovableWhy(proof, facts) {
  if (decidedOf(proof, facts) || misnamedWhy(proof, facts)) return null;
  const hosts = outOfReach(proof, facts);
  if (hosts.length) return { why: "hosts", hosts };
  return proof.by === "after-merge" || proof.by === "unrun" ? { why: proof.by } : null;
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
 * The entries one PR proves (#1556), as stated gives them: those an item it delivers serves (`claim`, exit.json's
 * `delivers`), or, with no claim yet, every one this stage proves.
 */
export function provedBy(plan, entries, claim = null) {
  const ids = claim?.length ? new Set(claim) : null;
  return stated(ids ? { ...plan, items: (plan?.items || []).filter((i) => ids.has(i.id)) } : plan, entries);
}

/**
 * The entries this stage proves (stated) whose proof no stage here can run whatever the plan says (unprovableWhy):
 * `[{entry, text, proof, why}]`, the plan-time Question's.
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
  return `Here ${commands}, and ${checks}, exactly as written: these are the only commands and checks a \`"command"\` or \`"check"\` proof names. An entry one of them proves (a required check whose job runs the test command the entry names, say) is proved by it. An entry none of them proves, whose command you run in your sandbox (one of the repository's scripts, a package script, a single test file, one this Objective adds), is \`"by": "stage"\` with \`"command"\`: you run it and record its output; its \`"hosts"\` names each host beyond this machine the command reaches, \`[]\` for none (never left out), and Pendulum asks a person about one your sandbox does not allow. Only one whose command you cannot run here is \`"by": "unrun"\` with \`"command"\` and \`"needs"\`: \`"protected-path"\` (it needs a handed-over change, a workflow's job), \`"unreachable"\` (a tool your sandbox cannot reach; a host is a \`"stage"\` proof's \`"hosts"\`) or \`"missing"\` (it is not on the default branch and this Objective does not add it; \`"addedBy"\`: the number of the issue or PR that adds it, if one does); Pendulum asks a person about it`;
}

/**
 * Why a plan's proofs (`list`, misnamed's) cannot stand, for the agent to fix them (ledger.mjs planExit's fault): each
 * entry by its id with what its proof names, then the contract (proofRule).
 */
export function misnamedText(list, facts) {
  const why = {
    named: (u) => `its proof names ${tick(bareRunner(u.proof, facts) ?? u.proof.command)}, marked \`named:\` for single tests only. Pendulum never runs it whole`,
    command: (u) => `its proof names the command ${tick(u.proof.command)}, not a validation command Pendulum runs here`,
    check: (u) => `its proof names the check ${tick(u.proof.check)}, not a required check here`,
    decision: (u) => `its proof cites decision ${tick(u.proof.decision)}, but no maintainer decision answered Pendulum's Question about this entry`,
    unrun: (u) => `its proof says no stage here runs ${tick(u.proof.command)}, but Pendulum runs it here as a validation command`,
    "no-hosts": () => "its proof is by stage and names no `hosts` list (each host beyond this machine its command reaches; `[]` for none)",
  };
  return `${list.map((u) => `entry ${u.entry}: ${why[u.why](u)}`).join("; ")}. ${proofRule(facts)}`;
}

/**
 * The ways on the plan-time Question offers for the entries `list` (unprovable's) beside rewriting the entry and
 * answering in a comment, from each proof's structure: `{check, handover}`. `check` (a required check runs the proof)
 * for any entry but one whose proof needs a handed-over change (`needs: "protected-path"`), which no check of the pull
 * request runs until a person has pushed the hand-over onto its branch (#1455); `handover` for such an entry, its
 * answer a comment's, so only where a decision model judges one (`facts.off` null).
 */
export function proofWays(list, facts) {
  const handed = (u) => u.why === "unrun" && u.proof.needs === "protected-path";
  return { check: list.some((u) => !handed(u)), handover: list.some(handed) && !facts.off };
}

/**
 * The plan-time Question for the entries `list` (unprovable's), or "": Pendulum's own line, naming each entry by its id
 * and the start of its text with why this stage cannot run its proof, from the proof's structure and `facts`, then the
 * ways on: rewrite the entry and resume, have a required check run its proof (for a `protected-path` need, the
 * hand-over instead: applied onto the open pull request's branch, the pull request's checks run with it), or answer
 * where its proof is accepted (a maintainer decision the next plan names as the entry's `decision` proof).
 */
export function proofQuestion(list, facts) {
  if (!list?.length) return "";
  const needs = {
    "protected-path": () => "needs a change on a protected path, which Pendulum hands over, before it can run",
    unreachable: () => "needs a host or tool this stage's sandbox cannot reach",
    missing: (p) => `is not on the default branch yet (${p.addedBy ? `added by #${p.addedBy}` : "nothing adds it"})`,
  };
  const why = {
    unrun: (u) => `its proof is the command ${tick(u.proof.command)}, which ${needs[u.proof.needs](u.proof)}`,
    hosts: (u) => `its proof is the command ${tick(u.proof.command)}, which reaches ${u.hosts.length === 1 ? "a host" : "hosts"} this stage's sandbox does not allow: ${u.hosts.map(tick).join(", ")}`,
    "after-merge": () => "its proof runs only after the merge",
  };
  const one = (u) => `${u.entry} ("${clip(u.text, NAMED_CLIP)}"): ${why[u.why](u)}`;
  const more = list.length > NAMED ? `; and ${list.length - NAMED} more` : "";
  const n = list.length === 1 ? "acceptance entry" : "acceptance entries";
  const each = list.length === 1 ? "the entry" : "each entry";
  const answer = facts.off ? `; ${noDecider(facts.off)}` : ", or answer in a comment where its proof is accepted";
  // A host the sandbox does not allow is opened to this Objective alone by its label (choice.mjs HOST_PREFIX), one that
  // fits GitHub's 50-character label limit (logic.mjs deniedHostsFix).
  const labels = [...new Set(list.flatMap((u) => u.hosts || []))].map((h) => `pendulum:host:${h}`).filter((l) => l.length <= 50);
  const open = labels.length ? `, or have a person who can push apply ${labels.map((l) => `\`${l}\``).join(", ")} to open ${labels.length === 1 ? "that host" : "those hosts"} to this Objective and resume` : "";
  const ways = proofWays(list, facts);
  const check = ways.check ? `, or have a required check run its proof (PENDULUM_CI_CHECKS${ways.handover ? "; not one that needs the handed-over change" : ""})` : "";
  const handover = ways.handover ? `, or, for a proof that needs the handed-over change, answer in a comment that the hand-over proves it: Pendulum posts that change on the issue, and \`pendulum handover ${facts.issue ?? "<issue>"} --push\` puts it onto the open pull request's branch, where the pull request's checks run with it` : "";
  return `no stage here can prove ${n} ${list.slice(0, NAMED).map(one).join("; ")}${more}. Rewrite ${each} so its pull request can prove it and resume${open}${check}${handover}${answer}`;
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
  const asked = proofQuestion(late, facts);
  const join = (first) => [decision.exit === "question" || own ? first : "", asked, own ? ownFix : ""].filter(Boolean).join("; ");
  // `question`: the same Question whole (logic.mjs openQuestion), which its comment holds; `reason` keeps the short form.
  return { exit: "question", reason: join(decision.reason), question: join(decision.question || decision.reason) };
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
