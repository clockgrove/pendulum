// Pendulum's own resume of a Block the repository's setup or install command made (#1392): the digest of the command
// settings a stage runs with, which such a Block records, and the rule the dispatcher resumes it by once they changed.
import { createHash } from "node:crypto";
import { COMMANDS_RESUMED } from "./logic.mjs";

/**
 * A digest of the command settings a stage runs with (inputs.mjs resolveInputs' `setup`, `install` and `validation`,
 * the repository's variables applied): what a Block made by the repository's own setup or install command records
 * (reconcile.mjs exitRecord `commands`), and what the dispatcher compares it with at each tick (commandsResume).
 */
export const commandsDigest = ({ setup = "", install = "", validation = [] } = {}) => createHash("sha256").update(JSON.stringify([setup ?? "", install ?? "", validation ?? []])).digest("hex").slice(0, 16);

/**
 * The digest a stage's exit decision (logic.mjs decideExit) puts on its Block, or null: only a Block the repository's
 * own command made (`commands`), still a setup gap as the stage applies it (a later step of the stage that made the
 * Block its own gave it another cause).
 */
export const blockCommands = (decision, inputs) => (decision?.exit === "blocked" && decision.commands === true && decision.cause === "setup" ? commandsDigest(inputs) : null);

/**
 * Whether Pendulum resumes a Blocked Objective by itself (#1392), from its exit records and `now`, the digest of the
 * command settings a stage on this pass's route would run with (commandsDigest). It does when the newest record is a
 * Block that the repository's own setup or install command made (it carries `commands`, the digest its stage ran
 * with), the settings differ from that Block's (`now` is another digest), and they have changed since Pendulum last
 * resumed the Objective (its newest `resumed` record, if any, is for another digest than `now`). So each Block resumes
 * at most once per change after it: a setup still broken Blocks again with `now` as its own digest and waits for a
 * person or the next change, which resumes it again; and a stage and a pass that read different settings never hand
 * it back and forth, since nothing changed between that resume and the Block after it.
 * Returns the `resumed` record's fields, or null.
 */
export function commandsResume(exits, now) {
  const last = (exits || []).at(-1);
  if (last?.kind !== "blocked" || typeof last.commands !== "string" || typeof now !== "string" || !now || now === last.commands) return null;
  if (exits.findLast((x) => x.kind === "resumed")?.commands === now) return null;
  return { kind: "resumed", commands: now, reason: COMMANDS_RESUMED };
}
