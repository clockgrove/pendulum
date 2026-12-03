// A reader as steps: its control flow is a generator that yields each read it needs next (a plain description: what,
// and the path or the item), takes the answer, or has the read's failure thrown in where it yielded, and returns what it
// read. `drive` is the I/O loop that makes those reads; a test drives the same generator with answers given as plain
// values, so the reader's own order, stops and skips are what it tests.

/**
 * Run the steps `steps` (a generator) to its end: each yielded step is answered by `perform(step)`, or, for `{await}`
 * (a promise the reader's own code made, no read), by that promise; a failure is thrown back in. Returns its value.
 */
export async function drive(steps, perform) {
  let r = steps.next();
  while (!r.done) {
    let answer;
    let failed = false;
    let error;
    try {
      answer = "await" in r.value ? await r.value.await : await perform(r.value);
    } catch (e) {
      failed = true;
      error = e;
    }
    r = failed ? steps.throw(error) : steps.next(answer);
  }
  return r.value;
}
