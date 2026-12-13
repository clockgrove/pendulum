// The finish card's reads and writes (finish-card.mjs finishCardSteps, postFinishCard's steps), driven by steps.mjs
// drive with GitHub's data as plain values. Nothing answers an HTTP request: the card's own reads, stops and writes run
// as they do on GitHub, and each step it takes is kept, in order, for the test to read.
import { finishCardSteps } from "../../scripts/lib/finish-card.mjs";
import { repoOf } from "../../scripts/lib/github.mjs";
import { drive } from "../../scripts/lib/steps.mjs";

/** GitHub's refusal of a read or write, as its client throws it. */
export const refusal = (status, more = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

/**
 * The finish card of Objective `issue` on acme/app (finishCardSteps, with its options `o`), each step answered from `w`:
 * - `branch`: the PRs on its branch, newest first; `pulls`: each PR read whole, by number ({pr, timeline, reviews,
 *   reviewComments});
 * - `comments`: the issue's comments, or a function of the read's count (1: the first read, 2: the one before the write);
 * - `timeline`, the issue's (`onTimeline`, called as it is read); `checks`, `required`, `records`; `threads`: each merged
 *   PR's review threads (github.mjs threadsOf's), by number, none when not given;
 * - `blockers`: each blocking issue's answer by `repo#number` (an issue, or a refusal); one not there is a 404;
 * - `fail`: by step name (`read` or `write`), the refusal thrown in at that step;
 * - `owed`: owed.mjs's reads of an owed hand-over, a function of the step.
 * Returns {result, steps}: postFinishCard's answer and each step as it was yielded.
 */
export async function cardSteps(issue, w, o = {}) {
  const steps = [];
  let reads = 0;
  const result = await drive(finishCardSteps(repoOf("acme/app"), issue, o), (s) => {
    steps.push(s);
    const fail = w.fail?.[s.read ?? s.write];
    if (fail) throw fail;
    // owed.mjs's reads of an owed hand-over (`owed`: head, pulls, graphql, standing), answered by `w.owed(step)`.
    if (s.owed) return w.owed ? w.owed(s) : null;
    switch (s.read) {
      case "branch":
        return w.branch ?? [];
      case "comments":
        reads += 1;
        return typeof w.comments === "function" ? w.comments(reads) : (w.comments ?? []);
      case "timeline":
        w.onTimeline?.();
        return w.timeline ?? [];
      case "pull":
        return w.pulls[s.number];
      case "pr":
        return w.pulls[s.number].pr;
      case "checks":
        return w.checks ?? [];
      case "required":
        return w.required ?? [];
      case "records":
        return w.records ?? [];
      case "threads":
        return w.threads?.[s.number] ?? [];
      case "blockers":
        return s.blockers.map((b) => {
          const a = w.blockers?.[`${b.repo}#${b.number}`];
          return a instanceof Error ? { error: a } : a ? { issue: a } : { error: refusal(404) };
        });
      default:
        return {};
    }
  });
  return { result, steps };
}

/** The steps' names, in order: `read` or `write`. */
export const stepNames = (steps) => steps.map((s) => s.read ?? s.write);
/** The card's body as the steps wrote it (post or edit), or undefined. */
export const written = (steps) => steps.find((s) => s.write === "post" || s.write === "edit")?.body;
