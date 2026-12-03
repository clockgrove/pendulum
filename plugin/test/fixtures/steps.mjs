// A reader's or writer's steps (steps.mjs), driven by the real drive with GitHub's answers given as plain values: the
// generator's own order, stops, retries and skips run as they do on GitHub. Nothing answers an HTTP request.
import assert from "node:assert/strict";
import { drive } from "../../scripts/lib/steps.mjs";

/** GitHub's refusal of a call, as its client throws it. */
export const refusal = (status, more = {}) => Object.assign(new Error(`HTTP ${status}`), { status, ...more });

/** A step the test gave no answer for: recorded by stepsOf, so the test fails even when the steps catch it. */
class NoAnswer extends Error {}
export const noAnswer = (step) => new NoAnswer(`no answer for ${JSON.stringify(step)}`);

/**
 * Drive `steps` to its end, each step answered by `answer(step)` (its value; a thrown error is the call's refusal):
 * `{value, error, asked}`, `asked` every step answered, in order (not the generator's own promises, `await`), `error`
 * what the steps threw. A step `answer` has no answer for (noAnswer) fails the test, whatever the steps did with it.
 */
export async function stepsOf(steps, answer) {
  const asked = [];
  const unanswered = [];
  let out;
  try {
    out = {
      value: await drive(steps, async (step) => {
        asked.push(step);
        try {
          return await answer(step);
        } catch (e) {
          if (e instanceof NoAnswer) unanswered.push(step);
          throw e;
        }
      }),
      asked,
    };
  } catch (error) {
    out = { error, asked };
  }
  assert.deepEqual(unanswered, [], "every step asked has an answer");
  return out;
}

/**
 * An answer by step from lists (`answers[key(step)]`), each consumed in order, its last entry kept for any later step
 * of that kind; an entry is a value, an Error (thrown: a refusal) or a function of the step.
 */
export function inOrder(answers, key) {
  const left = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, Array.isArray(v) ? [...v] : [v]]));
  return (step) => {
    const list = left[key(step)];
    if (!list?.length) throw noAnswer(step);
    const v = list.length > 1 ? list.shift() : list[0];
    if (v instanceof Error) throw v;
    return typeof v === "function" ? v(step) : v;
  };
}
