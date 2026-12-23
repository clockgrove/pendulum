// git's unified diff read as hunks, and a line carried through them: what the finding check, the answer gate and the
// hand-over's splice read line numbers from.

/**
 * The hunks of git's unified diff `text`: each `@@` header with its body (the file headers before the first dropped), and
 * the header's old side (`from`, `count`) and new side (`to`, `toCount`). [] for a diff with no hunk.
 */
export function hunksOf(text) {
  const out = [];
  let cur = null;
  for (const line of String(text || "").split("\n")) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      cur = { from: Number(h[1]), count: h[2] === undefined ? 1 : Number(h[2]), to: Number(h[3]), toCount: h[4] === undefined ? 1 : Number(h[4]), lines: [line] };
      out.push(cur);
    } else if (cur && /^[ +\-\\~]/.test(line)) cur.lines.push(line);
  }
  return out.map(({ lines, ...h }) => ({ ...h, text: lines.join("\n"), header: /^@@ [^@]* @@/.exec(lines[0])[0] }));
}

/**
 * Where old line `n` is in the new file, by `moves` (hunksOf of a `-U0` diff from old to new, in order): shifted past
 * every change before it; a line a change replaced or removed lands where that change is.
 */
export function newLine(moves, n) {
  let shift = 0;
  for (const m of moves) {
    // The last old line before the change: an insertion (no old line) follows its `from`.
    const before = m.count ? m.from - 1 : m.from;
    if (n <= before) break;
    if (n < m.from + m.count) return Math.max(1, m.to);
    shift += m.toCount - m.count;
  }
  return Math.max(1, n + shift);
}
