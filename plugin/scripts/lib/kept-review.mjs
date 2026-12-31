// Local reviewer answers live in the stage's usage directory, outside the harness's writable paths.
// GitHub decides which passes are still due. Neither a transcript nor a stage exit is needed here.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { earlierStages } from "./continue.mjs";
import { writeNew } from "./fsafe.mjs";
import { reviewMissed } from "./handoff.mjs";
import { log, redactSecrets } from "./inputs.mjs";
import { bugAnswer, decisionsSection, reviewOfValue } from "./logic.mjs";
import { objectiveSha } from "./objective-trust.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Include what the prompt abbreviates or hands over separately, even decisions too long to fit it. */
export function reviewGuards({ inputs, issueData, decisions, pr, read, earlier, ruleFiles, parts }, request, bug = false) {
  return {
    pr,
    head: read.head,
    text: objectiveSha(issueData.title, issueData.body),
    decisions: digest(decisionsSection(decisions, Infinity, { reviewer: true })),
    scope: digest([read.since, read.scoped, read.conflicts, read.scope.conflictOnly, read.merges, read.reviewDiff, earlier, ruleFiles, parts]),
    policy: bug ? null : inputs.reviewPolicy,
    harness: inputs.reviewerHarness,
    model: bug ? request.model : inputs.reviewerModel,
    effort: bug ? request.effort : inputs.reviewerEffort,
    fallback: bug ? null : digest(inputs.reviewerFallback ?? null),
    prompt: digest(request),
  };
}

/** Only the bug pass (entries null) can finish with comments alone. */
export function canKeepReview(structured, entries) {
  return !reviewMissed({ review: entries === null ? bugAnswer(structured) : reviewOfValue(structured), entries, judges: entries !== null });
}

export function reviewDecision(kept, now, entries) {
  if (!kept?.guards) return { post: false, unreadable: true };
  const changed = Object.keys(now).filter((key) => kept.guards[key] !== now[key]);
  if (changed.length) return { post: false, changed };
  return canKeepReview(kept.structured, entries) ? { post: true, changed } : { post: false, unreadable: true };
}

// A second interruption before posting can leave the newest answer several stages back.
function previousAnswer(ws, stages, file, guards, entries) {
  for (const from of stages) {
    const dir = join(ws, from);
    let kept;
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      const path = join(dir, file);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isFile()) kept = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      // A damaged answer costs one call.
    }
    const decision = reviewDecision(kept, guards, entries);
    if (decision.post) return { from, ok: true, structured: kept.structured };
    log(`${file} from ${from}: ${decision.unreadable ? "unreadable" : `${decision.changed.join(", ")} changed`}; running the reviewer`);
    return null;
  }
  if (stages.length) log(`no ${file} in an earlier stage; running the reviewer`);
  return null;
}

/** Keep the first answer immediately and the bug answer once the first pass has a review. */
export function openReviewAnswers({ usageDir, reentry, progress, review, bug, entries, ...values }) {
  const ws = dirname(usageDir);
  const stages = earlierStages(ws, usageDir, "review");
  const pass = (kind, request, judged) => {
    if (!request) return null;
    const guards = reviewGuards(values, request, judged === null);
    const file = `${kind}-answer.json`;
    const answer = previousAnswer(ws, stages, file, guards, judged);
    if (answer) {
      (reentry.keptReview ??= {})[kind] = answer.from;
      const line = `using the ${kind} answer from ${answer.from}`;
      log(line);
      progress.note(line);
    }
    return {
      answer,
      keep(rec) {
        if (!rec.ok || !canKeepReview(rec.structured, judged)) return;
        const path = join(usageDir, file);
        const temp = `${path}.${randomUUID()}`;
        try {
          writeNew(temp, JSON.stringify({ guards, structured: redactSecrets(rec.structured) }));
          renameSync(temp, path);
        } catch (e) {
          rmSync(temp, { force: true });
          log(`could not keep ${file} (${e.code ?? e.name})`);
        }
      },
    };
  };
  return { review: pass("review", review, entries), bug: pass("bug", bug, null) };
}
