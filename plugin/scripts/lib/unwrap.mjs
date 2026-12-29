// GitHub renders a single newline inside an issue body, a comment or a PR body as a line break, so Markdown written
// hard-wrapped at a column (as a repository's docs often are, and the agents that read them copy) shows broken
// mid-sentence lines there. unwrapMarkdown joins the lines of each paragraph and list item into one, the way CommonMark
// itself reads them, and leaves every other construct as written. When a line's construct is in doubt it is left alone:
// an extra line break is harmless, a wrong join is not.

const HTML_START = /^\s*<(pre|script|style|textarea)(?=[\s>]|$)/i;

/** Read one line at a time. Only a bare run of the opening character, at least as long, closes a fence. */
export function codeFence() {
  let open = null;
  return {
    get open() { return open; },
    read(line, maxIndent = Infinity) {
      const run = /^\s*(`{3,}|~{3,})(.*)$/s.exec(line);
      if (run && indentOf(line) > maxIndent) return open ? "code" : null;
      if (open) {
        if (!run || !run[1].startsWith(open) || run[2].trim()) return "code";
        open = null;
      } else {
        if (!run || (run[1][0] === "`" && run[2].includes("`"))) return null;
        open = run[1];
      }
      return "delimiter";
    },
  };
}

// A `$$` math block: a line that is `$$` alone opens one, up to the next line ending in `$$`; `$$ ... $$` is one line.
const MATH = /^\s*\$\$(.*\$\$)?\s*$/;
const MATH_END = /\$\$\s*$/;
// A line that neither joins the line above nor takes the next, at any indentation (so one nested in a list item too): a
// heading, a quote, HTML (an HTML comment included), a thematic break or a setext underline.
const STANDALONE = /^\s*(#{1,6}(\s|$)|>|<|([-*_])(\s*\3){2,}\s*$|=+\s*$|-+\s*$)/;
// A link reference or footnote definition: it and the line after it (its destination or title) stand alone.
const DEFINITION = /^\s*\[[^\]]+\]:/;
// A table's delimiter row (`| --- | :-: |`, `--- | ---`): it, the line above it (the header) and every line after it up to
// a blank line (the table's rows) stand alone.
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
// A list item at any indentation (so a nested one too): it never joins the line above, and its lines run on.
const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s/;
// A hard break: two trailing spaces or a backslash.
const HARD_BREAK = /( {2,}|\\)$/;

const isDelimiter = (line = "") => line.includes("|") && DELIMITER.test(line);

/** `line`'s indentation in columns, a tab running to the next multiple of 4. */
function indentOf(line) {
  let w = 0;
  for (const ch of line) {
    if (ch === " ") w += 1;
    else if (ch === "\t") w += 4 - (w % 4);
    else break;
  }
  return w;
}

/**
 * The end test of the raw block `lines[i]` opens, with whether that line already closes it, or null when it opens none.
 * A fence closes on a fence line of its character, at least as long, indented less than 4 columns past the opener; a
 * `$$` with no line after it to close it is plain text.
 */
function rawBlock(lines, i) {
  const line = lines[i];
  const fence = codeFence();
  if (fence.read(line)) {
    const max = indentOf(line) + 3;
    return { ends: (l) => fence.read(l, max) === "delimiter", closed: false };
  }
  const m = HTML_START.exec(line);
  if (m) {
    const close = `</${m[1].toLowerCase()}>`;
    const ends = (l) => l.toLowerCase().includes(close);
    return { ends, closed: ends(line.slice(m[0].length)) };
  }
  const math = MATH.exec(line);
  if (!math) return null;
  if (math[1] !== undefined) return { ends: null, closed: true };
  const ends = (l) => MATH_END.test(l);
  return lines.slice(i + 1).some(ends) ? { ends, closed: false } : null;
}

/**
 * `text` with each paragraph's and list item's soft-wrapped lines joined by a space. Fenced code, math and raw HTML
 * blocks, indented code, tables, headings, definitions, HTML and quotes keep their lines; a blank line, a hard break or
 * a line that starts a block ends the run. A list item's continuation lines join the item. Pure.
 */
export function unwrapMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let raw = null; // the open raw block's end test
  let open = false; // the last line out is a paragraph or list-item line the next may continue
  let table = false; // from a table's delimiter row up to the next blank line or block
  let definition = false; // the line before is a link reference or footnote definition
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (raw) {
      out.push(line);
      if (raw(line)) raw = null;
      continue;
    }
    const blank = !line.trim();
    const block = blank ? null : rawBlock(lines, i);
    if (block) {
      if (!block.closed) raw = block.ends;
      out.push(line);
      open = table = definition = false;
      continue;
    }
    const after = definition;
    definition = !blank && DEFINITION.test(line);
    if (blank) table = false;
    else if (isDelimiter(line)) table = true;
    // A blank line, indented code (a line 4 or more columns in that no paragraph or list-item line runs on to: after a
    // blank line, a block, another code line or at the start, in a list item or not), a table's header and rows, a
    // definition and the line after it, and a line that starts a block of its own.
    const alone = blank || table || definition || after || isDelimiter(lines[i + 1]) || (!open && indentOf(line) >= 4) || STANDALONE.test(line);
    if (alone) {
      out.push(line);
      open = false;
      continue;
    }
    if (open && !LIST_ITEM.test(line)) out[out.length - 1] = `${out[out.length - 1].trimEnd()} ${line.trimStart()}`;
    else out.push(line);
    open = !HARD_BREAK.test(line);
  }
  return out.join("\n");
}
