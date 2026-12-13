// #830: git's own three-way merge at a finer grain than a line. A Markdown paragraph is one long line, so two edits to
// different sentences of it are one conflict to git. Split into sentences, one to a line, by Unicode's sentence-boundary
// rules (UAX #29, Intl.Segmenter), the same text merges with `git merge-file`, and a clean result joins back exactly.
// No rule of Pendulum's own decides where a sentence ends, and nothing here reads what the text says.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { exec } from "./proc.mjs";

const SEGMENTER = new Intl.Segmenter("und", { granularity: "sentence" });
// What stands for a line break of the text in its split form, at the end of its line's last unit: a control character no
// text file is expected to hold; a text that holds it is not split (null), so the split form always joins back to the
// text it came from.
const BREAK = "\u001e";

/**
 * The prose files the sentence merge is for, by file type: Markdown, plain text, reStructuredText or AsciiDoc, by the
 * language git reports for the path in its `linguist-language` attribute, else as documentation by its
 * `linguist-documentation` attribute, else by its extension. Never code, data, config or a lockfile.
 */
const PROSE_EXTENSIONS = new Set([".md", ".markdown", ".mdown", ".mkd", ".txt", ".text", ".rst", ".adoc", ".asciidoc"]);
const PROSE_LANGUAGES = new Set(["markdown", "text", "restructuredtext", "asciidoc"]);
export function isProse(path, { language = "unspecified", documentation = "unspecified" } = {}) {
  if (!["unspecified", "unset"].includes(language)) return PROSE_LANGUAGES.has(language.toLowerCase());
  if (documentation === "set" || documentation === "true") return true;
  return PROSE_EXTENSIONS.has(extname(path).toLowerCase());
}

/** The attributes isProse reads, as `git check-attr -z` printed them for each path: a Map of path to {language, documentation}. */
export const PROSE_ATTRS = ["linguist-language", "linguist-documentation"];
export function proseAttrs(stdout) {
  const out = new Map();
  const f = String(stdout).split("\0");
  for (let i = 0; i + 2 < f.length; i += 3) {
    if (!out.has(f[i])) out.set(f[i], {});
    out.get(f[i])[f[i + 1] === "linguist-language" ? "language" : "documentation"] = f[i + 2];
  }
  return out;
}

/**
 * `text` with each sentence, and the white space after it, on a line of its own, each line break of the text kept at the
 * end of its line's last unit (BREAK); null when the text holds BREAK. joinSentences undoes it exactly. Every line of the
 * text ends in a unit of its own, so edits on two adjacent lines are edits on adjacent units and conflict as git's line
 * merge has them: the split is only ever finer than a line within it.
 */
export function splitSentences(text) {
  const s = String(text ?? "");
  if (s.includes(BREAK)) return null;
  const out = [];
  const lines = s.split("\n");
  lines.forEach((line, i) => {
    const units = [];
    // The white space after a sentence is its own unit, so a sentence added after another one in the line is an
    // insertion, never an edit of its neighbour.
    for (const { segment } of SEGMENTER.segment(line)) {
      const [, body, gap] = /^(.*?)(\s*)$/s.exec(segment);
      if (body) units.push(body);
      if (gap) units.push(gap);
    }
    if (i < lines.length - 1) {
      if (units.length) units[units.length - 1] += BREAK;
      else units.push(BREAK);
    }
    out.push(...units);
  });
  return `${out.join("\n")}\n`;
}

/** The text splitSentences split into `split`. */
export const joinSentences = (split) => String(split).replace(/\n$/, "").split("\n").join("").replaceAll(BREAK, "\n");

/**
 * git's three-way merge of three texts (`git merge-file -p`): {code, text}, `code` 0 for a clean merge, more for its
 * conflicts (with `extra` options, such as diff3 markers), below 0 or null for a file git will not merge (a binary one).
 * `dir`: where its three files are written for the while.
 */
async function merge({ ours, base, theirs, dir, extra = [] }) {
  const d = mkdtempSync(join(dir, "merge-"));
  try {
    const files = Object.entries({ ours, base, theirs }).map(([name, text]) => {
      writeFileSync(join(d, name), String(text ?? ""));
      return join(d, name);
    });
    const env = { PATH: process.env.PATH, HOME: d, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C" };
    const r = await exec("git", ["merge-file", "-p", ...extra, ...files], { cwd: d, env });
    return { code: r.code, text: r.stdout };
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

/** git's three-way merge of three texts: the merged text when it is clean, else null. */
export async function mergeFile(texts) {
  const r = await merge(texts);
  return r.code === 0 ? r.text : null;
}

/**
 * git's three-way merge of three texts, each of its conflicts then handed to `resolve` as its three sides' lines (ours,
 * the base's, theirs; each line with its break): what it gives (a text) stands for the conflict, null leaves it one. The
 * merged text when every conflict resolves so; else null.
 */
export async function conflictMerge({ ours, base, theirs, dir }, resolve) {
  const texts = [ours, base, theirs].map((t) => String(t ?? ""));
  // A last line with no line break, on every side: merged as one with it, and the break taken off again. On some sides
  // only, the break is itself a change: git's line merge alone.
  const bare = texts.map((t) => t !== "" && !t.endsWith("\n"));
  if (bare.every(Boolean)) {
    const merged = await conflictMerge({ ours: `${texts[0]}\n`, base: `${texts[1]}\n`, theirs: `${texts[2]}\n`, dir }, resolve);
    return merged === null ? null : merged.slice(0, -1);
  }
  if (bare.some(Boolean)) return mergeFile({ ours: texts[0], base: texts[1], theirs: texts[2], dir });
  // A marker longer than any run of marker characters a line of the three starts with, so no line of theirs reads as one.
  const n = Math.max(7, ...texts.flatMap((t) => t.split("\n").map((l) => /^[<|=>]*/.exec(l)[0].length))) + 1;
  const r = await merge({ ours: texts[0], base: texts[1], theirs: texts[2], dir, extra: ["--diff3", `--marker-size=${n}`] });
  if (r.code === 0) return r.text;
  if (!(r.code > 0)) return null;
  const marks = ["<", "|", "=", ">"].map((c) => c.repeat(n));
  const mark = (l) => marks.findIndex((m) => l.startsWith(m) && !l.startsWith(`${m}${m[0]}`));
  const lines = String(r.text).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (mark(lines[i]) !== 0) {
      out.push(lines[i]);
      continue;
    }
    // <<< ours ||| base === theirs >>>: the lines between each marker and the next, in that order.
    const sides = [[], [], []];
    let k = 0;
    for (i += 1; i < lines.length && k < 3; i++) {
      const m = mark(lines[i]);
      if (m === -1) sides[k].push(lines[i]);
      else if (m === k + 1) k += 1;
      else return null;
    }
    if (k < 3) return null;
    i -= 1;
    const text = await resolve({ ours: sides[0], base: sides[1], theirs: sides[2] });
    if (text === null) return null;
    out.push(text);
  }
  return out.join("");
}

/**
 * git's three-way merge at sentence grain, finer than a line only within a line: git's line merge, each of its conflicts
 * then merged on its sentences when it is one line on every side (the base's, ours, theirs). A conflict where the base
 * has no line (both sides only added lines at one place: a new section after the same heading) keeps both, ours first.
 * The merged text when every conflict merges clean so; else null. Any other conflict of more lines (edits on adjacent
 * lines, a line added beside one edited) stays a conflict, as git's line merge has it.
 */
export async function sentenceMerge({ ours, base, theirs, dir }) {
  return conflictMerge({ ours, base, theirs, dir }, async (c) => {
    if (!c.base.length) return [...c.ours, ...c.theirs].join("");
    if ([c.ours, c.base, c.theirs].some((s) => s.length !== 1)) return null;
    const split = [c.ours[0], c.base[0], c.theirs[0]].map(splitSentences);
    if (split.includes(null)) return null;
    const one = await mergeFile({ ours: split[0], base: split[1], theirs: split[2], dir });
    return one === null ? null : joinSentences(one);
  });
}

/**
 * Whether `head` already holds the change from `base` to `theirs`: git's merge of that change into it is clean and
 * changes nothing, at line grain or, for a prose file (`prose`, isProse), at sentence grain (sentenceMerge). So a line or
 * a sentence the change edits is in `head` as the change leaves it (the same edit made on both sides included), and what
 * `head` changed elsewhere does not count against it.
 */
export async function holdsChange({ head, base, theirs, dir, prose = false }) {
  if ((await mergeFile({ ours: head, base, theirs, dir })) === String(head)) return true;
  return prose && (await sentenceMerge({ ours: head, base, theirs, dir })) === String(head);
}
