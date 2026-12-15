// The decisions bench/sandbox-check.mjs makes on what a harness start or a harness CLI answered: on an error's code and a
// stream's parsed events, never on their words.
import { jsonLines } from "../../plugin/scripts/lib/usage.mjs";

/** Whether a harness start refused on the .git identity check itself (GitRefusal's code), not on any other refusal. */
export const refusedOnGitIdentity = (e) => e?.code === "git-identity";

/** Whether `codex exec --json` started a session: a `thread.started` event among its parsed JSON lines. */
export const codexStarted = (stdout) => jsonLines(stdout).some((e) => e?.type === "thread.started");
