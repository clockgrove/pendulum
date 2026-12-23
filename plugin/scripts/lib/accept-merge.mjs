// `pendulum accept-merge <issue>`: the command stays through 1.x with its flags, its JSON shape and its exits, and
// refuses every call, writing nothing. Pendulum keeps no merge for a person to accept: a conflict's resolution is pushed
// to the PR's branch once it meets the exact checks (update.mjs resolveMerge), and the review of it judges what it
// lost; one that could not be finished is named in the Block's notice, and the next stage merges again.
import { resumeCommand } from "./activation.mjs";

/** The JSON schema of `pendulum accept-merge --json`: its name and major version. */
export const ACCEPT_MERGE_SCHEMA = "pendulum-accept-merge/1";
/** The exit codes: shown, or accepted and resumed; refused, nothing written; pushed, but the resume not counted (yet). */
export const ACCEPT_MERGE_EXIT = Object.freeze({ shown: 0, accepted: 0, refused: 1, unconfirmed: 2 });

/**
 * The result of `pendulum accept-merge <n>` on `repo` (`owner/name`): refused with the code `no-kept`, every field of
 * the schema present, and the resume as what follows. `accept`: the sha given with --accept, echoed.
 */
export function acceptMerge(n, { repo, accept = null }) {
  const reason = "this version of Pendulum keeps no merge to accept: a conflict's resolution is pushed to the pull request's branch and its review judges it, and a Blocked Objective's next stage merges the default branch again";
  const next = [{ why: "resumes the Objective if it is Blocked: its work stage merges the default branch again and resolves the conflict", command: resumeCommand(n, repo) }];
  return { schema: ACCEPT_MERGE_SCHEMA, repo, issue: n, url: null, pr: null, accept, outcome: "refused", exit: ACCEPT_MERGE_EXIT.refused, refused: { code: "no-kept", reason }, kept: null, generated: [], defaultBranch: null, paths: [], pushed: null, resumed: null, dropped: null, error: null, next };
}

/** acceptMerge's result as the line a person reads. */
export function acceptMergeText(r) {
  const next = r.next.map((x) => `${x.command} (${x.why})`).join("; ");
  return `#${r.issue}: nothing written: ${r.refused.reason} (${r.refused.code}).${next ? ` Next: ${next}` : ""}\n`;
}
