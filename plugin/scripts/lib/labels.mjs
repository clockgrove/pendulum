// Display labels change one group at a time. Replacing GitHub's whole list would undo a person's concurrent edit.
import { addLabels, getIssue, labelsNow, removeLabel } from "./github.mjs";
import { labelNames } from "./issue-meta.mjs";
import { REVIEW_LABEL } from "./logic.mjs";
import { drive } from "./steps.mjs";

/** Put on the missing labels together, then take off only surplus ones in `own`. Each answer replaces the whole
 * list. A label another writer puts back is theirs. `removed` lets the status writer spot a stage it hadn't seen. */
export function* displaySteps(number, shown, want, own = () => []) {
  let labels = labelNames(shown);
  const added = new Set();
  const removed = [];
  for (;;) {
    const add = want.filter((l) => !labels.includes(l) && !added.has(l));
    if (add.length) {
      const answer = yield { write: "on", number, labels: add };
      for (const l of add) added.add(l);
      labels = Array.isArray(answer) ? labelNames(answer) : labels.concat(add);
      continue;
    }
    const label = own(labels).find((l) => !want.includes(l) && !removed.includes(l));
    if (!label) return { labels, removed };
    const answer = yield { write: "off", number, label };
    removed.push(label);
    labels = Array.isArray(answer) ? labelNames(answer) : labels.filter((l) => l !== label);
  }
}

/** One display step on an issue or PR. */
export const displayIO = (repo, opts) => async (s) => {
  if (s.read === "labels") return (await getIssue(repo, s.number, opts)).labels;
  return s.write === "off" ? removeLabel(repo, s.number, s.label, opts) : addLabels(repo, s.number, s.labels, opts);
};

/** A missing list cannot rule out a review label left on by an earlier pass. */
export const mayHaveReview = (labels) => !labels || labelNames(labels).includes(REVIEW_LABEL);

/** A review needs a fresh labeled event. When the labels are unknown, a single removal costs no more than a read. */
export function* relabelSteps(labels) {
  if (mayHaveReview(labels)) {
    try {
      yield { write: "unlabel" };
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  yield { write: "label" };
}

export function askReview(repo, pr, opts) {
  const steps = relabelSteps(labelsNow(repo, pr.number, pr.labels));
  return drive(steps, (s) => s.write === "unlabel" ? removeLabel(repo, pr.number, REVIEW_LABEL, opts) : addLabels(repo, pr.number, [REVIEW_LABEL], opts));
}
