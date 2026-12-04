// #830: git's own three-way merge at a finer grain than a line. A Markdown paragraph is one long line, so two edits to
// different sentences of it are one conflict to git. Split into sentences, one to a line, by Unicode's sentence-boundary
// rules (UAX #29, Intl.Segmenter), the same text merges with `git merge-file`, and a clean result joins back exactly.
// No rule of Pendulum's own decides where a sentence ends, and nothing here reads what the text says.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "./proc.mjs";

const SEGMENTER = new Intl.Segmenter("und", { granularity: "sentence" });
// The line that stands for a line break of the text in its split form: a control character no text file is expected to
// hold; a text that holds it is not split (null), so the split form always joins back to the text it came from.
const BREAK = "\u001e";

/**
 * `text` with each sentence, and the white space after it, on a line of its own, and each of its line breaks a line
 * holding BREAK alone; null when the text holds BREAK. joinSentences undoes it exactly.
 */
export function splitSentences(text) {
  const s = String(text ?? "");
  if (s.includes(BREAK)) return null;
  const out = [];
  s.split("\n").forEach((line, i) => {
    if (i) out.push(BREAK);
    // The white space after a sentence is its own unit, so a sentence added after the last one, or before the first,
    // is an insertion, never an edit of its neighbour.
    for (const { segment } of SEGMENTER.segment(line)) {
      const [, body, gap] = /^(.*?)(\s*)$/s.exec(segment);
      if (body) out.push(body);
      if (gap) out.push(gap);
    }
  });
  return `${out.join("\n")}\n`;
}

/** The text splitSentences split into `split`. */
export const joinSentences = (split) => String(split).replace(/\n$/, "").split("\n").map((l) => (l === BREAK ? "\n" : l)).join("");

/**
 * git's three-way merge of three texts (`git merge-file -p`): the merged text when it is clean, else null (a conflict, or
 * a file git will not merge, such as a binary one). `dir`: where its three files are written for the while.
 */
export async function mergeFile({ ours, base, theirs, dir }) {
  const d = mkdtempSync(join(dir, "merge-"));
  try {
    const files = Object.entries({ ours, base, theirs }).map(([name, text]) => {
      writeFileSync(join(d, name), String(text ?? ""));
      return join(d, name);
    });
    const env = { PATH: process.env.PATH, HOME: d, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C" };
    const r = await exec("git", ["merge-file", "-p", ...files], { cwd: d, env });
    return r.code === 0 ? r.stdout : null;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

/** git's three-way merge at sentence grain: the merged text, joined back, when it is clean; else null. */
export async function sentenceMerge({ ours, base, theirs, dir }) {
  const split = [ours, base, theirs].map(splitSentences);
  if (split.includes(null)) return null;
  const merged = await mergeFile({ ours: split[0], base: split[1], theirs: split[2], dir });
  return merged === null ? null : joinSentences(merged);
}

/**
 * Whether `head` already holds the change from `base` to `theirs`: git's merge of that change into it is clean and
 * changes nothing, at line grain or at sentence grain. So a line or a sentence the change edits is in `head` as the change
 * leaves it (the same edit made on both sides included), and what `head` changed elsewhere does not count against it.
 */
export async function holdsChange({ head, base, theirs, dir }) {
  if ((await mergeFile({ ours: head, base, theirs, dir })) === String(head)) return true;
  const split = [head, base, theirs].map(splitSentences);
  if (split.includes(null)) return false;
  return (await mergeFile({ ours: split[0], base: split[1], theirs: split[2], dir })) === split[0];
}
