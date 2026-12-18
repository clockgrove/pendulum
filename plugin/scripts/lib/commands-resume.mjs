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
 * setup Block that the repository's own setup or install command made (cause `setup`, carrying `commands`, the digest
 * its stage ran with), the settings differ from that Block's (`now` is another digest), and Pendulum has not resumed it
 * for `now` already in the run of such Blocks and `resumed` records that ends at it (any other record, a delivery or a
 * person's stop, starts a new run). So each distinct digest resumes a run at most once: a setup still broken Blocks
 * again and waits for a person or another change, reverting a bad setup resumes it, and passes that read different
 * settings (two machines' serves, each with its own local setup) each resume it once and then wait, never back and forth.
 * Returns the `resumed` record's fields, or null.
 */
export function commandsResume(exits, now) {
  const list = exits || [];
  const last = list.at(-1);
  if (last?.kind !== "blocked" || last.cause !== "setup" || typeof last.commands !== "string" || typeof now !== "string" || !now || now === last.commands) return null;
  let i = list.length - 1;
  while (i > 0 && (list[i - 1].kind === "resumed" || (list[i - 1].kind === "blocked" && typeof list[i - 1].commands === "string"))) i -= 1;
  if (list.slice(i).some((x) => x.kind === "resumed" && x.cause === "commands" && x.commands === now)) return null;
  return { kind: "resumed", cause: "commands", commands: now, reason: COMMANDS_RESUMED };
}
