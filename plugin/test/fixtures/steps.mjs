// A reader's or writer's steps (steps.mjs), driven by the real drive with GitHub's answers given as plain values: the
// generator's own order, stops, retries and skips run as they do on GitHub. Nothing answers an HTTP request.
import { drive } from "../../scripts/lib/steps.mjs";

/** GitHub's refusal of a call, as its client throws it. */
export const refusal = (status, more = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

/**
 * Drive `steps` to its end, each step answered by `answer(step)` (its value; a thrown error is the call's refusal):
 * `{value, error, asked}`, `asked` every step answered, in order (not the generator's own promises, `await`), `error`
 * what the steps threw.
 */
export async function stepsOf(steps, answer) {
  const asked = [];
  try {
    return { value: await drive(steps, (step) => (asked.push(step), answer(step))), asked };
  } catch (error) {
    return { error, asked };
  }
}

/**
 * An answer by step from lists (`answers[key(step)]`), each consumed in order, its last entry kept for any later step
 * of that kind; an entry is a value, an Error (thrown: a refusal) or a function of the step.
 */
export function inOrder(answers, key) {
  const left = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  return (step) => {
    const list = left[key(step)];
    if (!list?.length) throw new Error(`no answer for ${JSON.stringify(step)}`);
    const v = list.length > 1 ? list.shift() : list[0];
    if (v instanceof Error) throw v;
    return typeof v === "function" ? v(step) : v;
  };
}
