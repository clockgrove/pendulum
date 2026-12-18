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
 * Whether Pendulum resumes a Blocked Objective by itself (#1392), from its exit records and `now`, the digest of the
 * command settings a stage on this pass's route would run with (commandsDigest): the newest record is a
 * Block that the repository's own setup or install command made (it carries `commands`, the digest its stage ran
 * with), the settings have changed since (`now` differs), and no earlier `resumed` record is for `now`. So each
 * distinct change resumes it at most once: a setup still broken Blocks again with `now` as its own digest and waits
 * for a person or the next change, and two passes that read different settings can never hand it back and forth.
 * Returns the `resumed` record's fields, or null.
 */
export function commandsResume(exits, now) {
  const last = (exits || []).at(-1);
  if (last?.kind !== "blocked" || typeof last.commands !== "string" || typeof now !== "string" || !now || now === last.commands) return null;
  if (exits.some((x) => x.kind === "resumed" && x.commands === now)) return null;
  return { kind: "resumed", commands: now, reason: COMMANDS_RESUMED };
}
