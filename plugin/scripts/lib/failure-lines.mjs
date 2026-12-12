/**
 * The lines in a failed command's output that test and task runners print to mark the failure. They are picked from the
 * whole output before any tail is cut, so a failure printed early in a long run is not lost to what came after it.
 * MARKS is the data: each runner's own failure marker, and how many lines after it belong to it. There is no parser per
 * runner.
 */

// Before matching: colour codes, turbo's task prefix (`@scope/pkg:test: `, `@scope/pkg#test: `) and the indent.
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
const TASK_PREFIX = /^@?[\w./-]+[#:][\w:-]+:\s/;
// `after`: the lines that follow the marked one and belong to it (an error's location and code frame); blank ones are skipped.
const MARKS = [
  { re: /^Failed:\s+\S/, after: 0 }, // turbo's summary: `Failed:    @scope/pkg#test`
  { re: /^(?:ERROR\s|\S*\s*ERR!\s)/, after: 0 }, // turbo's `ERROR  run failed: …`, npm's and turbo 1's `ERR! …`
  { re: /^(?:FAIL|[×✗✖])\s+\S/u, after: 0 }, // vitest and jest: `FAIL  test/x.test.ts > name`, `× name 12ms`
  { re: /^not ok \d/, after: 0 }, // node:test and TAP
  { re: /^(?:[\w$.]*Error|Exception)(?:\s*\[[\w-]+\])?:\s/, after: 7 }, // `Error: …`, `AssertionError [ERR_ASSERTION]: …`
];

/**
 * The picks' bounds. FAILURE_LINES.lines: a red with more marked lines than this is one whose first and last are what a
 * reader needs (the first failure, and the runner's summary of which tasks failed); the middle is dropped, and the count
 * says so. FAILURE_LINES.chars: one line's cut (a stack-free line of a real failure fits well within it).
 */
export const FAILURE_LINES = { lines: 40, last: 10, chars: 300 };

/**
 * The failure's own lines in `text`, as printed less colour codes, each cut at FAILURE_LINES.chars, a line printed twice
 * kept once; at most FAILURE_LINES.lines (the first ones and the last FAILURE_LINES.last), with a count of the dropped.
 */
export function failureLines(text) {
  const all = String(text || "").replace(ANSI, "").split("\n");
  const picked = [];
  const seen = new Set();
  let owed = 0;
  for (const line of all) {
    const bare = line.replace(TASK_PREFIX, "").trim();
    const mark = MARKS.find((m) => m.re.test(bare));
    if (mark || (owed > 0 && bare)) {
      const kept = line.trimEnd().slice(0, FAILURE_LINES.chars);
      if (!seen.has(kept)) picked.push(kept);
      seen.add(kept);
      owed = mark ? mark.after : owed - 1;
    }
  }
  if (picked.length <= FAILURE_LINES.lines) return picked;
  const head = FAILURE_LINES.lines - FAILURE_LINES.last;
  return [...picked.slice(0, head), `[pendulum] ${picked.length - FAILURE_LINES.lines} more failure line(s) not shown`, ...picked.slice(-FAILURE_LINES.last)];
}

/**
 * `tail`'s last `size` characters with the failure lines (`lines`, failureLines) before them, when the tail does not
 * already hold them all. The lines take at most half of `size`, so the tail is never replaced.
 */
export function withFailureLines(lines, tail, size) {
  const end = String(tail || "").slice(-size);
  const plain = end.replace(ANSI, "");
  if (!lines?.length || lines.every((l) => plain.includes(l))) return end;
  let block = "";
  for (const l of lines) {
    if (block.length + l.length + 1 > size / 2) break;
    block += `${l}\n`;
  }
  if (!block) return end;
  const head = `[pendulum] the failure's own lines, picked from the whole output:\n${block}[pendulum] the output's end:\n`;
  return `${head}${end.slice(-Math.max(0, size - head.length))}`;
}
