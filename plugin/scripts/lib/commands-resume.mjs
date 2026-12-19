// Pendulum's own resume of a Block the repository's setup or install command made (#1392): the digest of the command
// settings a stage runs with, which such a Block records, and the rule the dispatcher resumes it by once they changed.
import { createHash } from "node:crypto";
import { RESUME_REASONS } from "./logic.mjs";

/**
 * A digest of the command settings a stage runs with (inputs.mjs resolveInputs' `setup`, `install` and `validation`,
 * the repository's variables applied): what a Block made by the repository's own setup or install command records
 * (reconcile.mjs exitRecord `commands`), and what the dispatcher compares it with at each tick (commandsResume).
 * Both are of the default branch's settings, which is all the dispatcher reads: a stage running with what a person's
 * commit on its branch sets instead (#1451, checkout.mjs branchSettings) keeps the default branch's in
 * `defaultCommands`, and those are digested. So Pendulum's own resume follows the default branch's settings alone; after
 * a change on the branch, the person who pushed it resumes.
 */
export const commandsDigest = ({ setup = "", install = "", validation = [], defaultCommands = null } = {}) => {
  const of = defaultCommands ?? { setup, install, validation };
  return createHash("sha256").update(JSON.stringify([of.setup ?? "", of.install ?? "", of.validation ?? []])).digest("hex").slice(0, 16);
};

/**
 * The digest a stage's exit decision (logic.mjs decideExit) puts on its Block, or null: only a Block the repository's
 * own command made (`commands`), still a setup gap as the stage applies it (a later step of the stage that made the
 * Block its own gave it another cause).
 */
export const blockCommands = (decision, inputs) => (decision?.exit === "blocked" && decision.commands === true && decision.cause === "setup" ? commandsDigest(inputs) : null);

/**
 * Whether Pendulum already made this resume: among `list`, an Objective's exit records since its last restart, a
 * `resumed` record of `cause` whose `cause` field is `now` and which resumed a Block whose `field` held what the
 * newest record's holds. A resume is the pair (what the Block carried, what the pass has now), and each pair is made
 * once: the records between (a delivery the resumed stage wrote, a later Block) do not make it new again.
 */
export const resumedPair = (list, cause, field, now) => list.some((x, k) => x.kind === "resumed" && x.cause === cause && x[cause] === now && list[k - 1]?.kind === "blocked" && list[k - 1][field] === list.at(-1)[field]);

/**
 * Whether Pendulum resumes a Blocked Objective by itself (#1392), from its exit records and `now`, the digest of the
 * command settings a stage on this pass's route would run with (commandsDigest). It does when the newest record is a
 * setup Block that the repository's own setup or install command made (cause `setup`, carrying `commands`, the digest
 * its stage ran with), the settings differ from that Block's (`now` is another digest), and Pendulum has not, since the
 * Objective's last restart, resumed a Block of that same digest for `now` (resumedPair). So each change from one digest
 * to another resumes it once: a setup still broken Blocks again and waits for a person or another change, reverting a
 * bad setup resumes it, and passes that read different settings (two machines' serves, each with its own local setup)
 * each resume the other's Block once and then wait, never back and forth, whatever their stages wrote between.
 * Returns the `resumed` record's fields, or null.
 */
export function commandsResume(exits, now) {
  const list = exits || [];
  const last = list.at(-1);
  if (last?.kind !== "blocked" || last.cause !== "setup" || typeof last.commands !== "string" || typeof now !== "string" || !now || now === last.commands) return null;
  if (resumedPair(list, "commands", "commands", now)) return null;
  return { kind: "resumed", cause: "commands", commands: now, reason: RESUME_REASONS.commands };
}
