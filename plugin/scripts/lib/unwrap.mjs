// GitHub renders a single newline inside an issue body, a comment or a PR body as a line break, so Markdown written
// hard-wrapped at a column (as a repository's docs often are, and the agents that read them copy) shows broken
// mid-sentence lines there. unwrapMarkdown joins the lines of each paragraph and list item into one, the way CommonMark
// itself reads them, and leaves every other construct as written. When a line's construct is in doubt it is left alone:
// an extra line break is harmless, a wrong join is not.

// A block whose lines are kept as written up to its end, at any indentation (so one nested in a list item too): a fence,
// a `$$` math block, or an HTML <pre>, <script>, <style> or <textarea> block.
const RAW_START = /^\s*(?:(`{3,}|~{3,})|\$\$|<(pre|script|style|textarea)(?=[\s>]|$))/i;
const FENCE_END = /^\s*(`{3,}|~{3,})\s*$/;
const MATH_END = /\$\$\s*$/;
// A line that neither joins the line above nor takes the next: a heading, a quote, HTML (an HTML comment included), a
// thematic break, a setext underline, a link reference or footnote definition, or a table row (any line with a pipe).
const STANDALONE = /^\s{0,3}(#{1,6}(\s|$)|>|<|([-*_])(\s*\3){2,}\s*$|=+\s*$|-+\s*$|\[[^\]]+\]:)|\|/;
// A list item at any indentation (so a nested one too): it never joins the line above, and its lines run on.
const LIST_ITEM = /^\s*([-*+]|\d{1,9}[.)])\s/;
// A hard break: two trailing spaces or a backslash.
const HARD_BREAK = /( {2,}|\\)$/;

/** The end test of the raw block `line` opens, with whether `line` already closes it, or null when it opens none. */
function rawBlock(line) {
  const m = RAW_START.exec(line);
  if (!m) return null;
  const rest = line.slice(m[0].length);
  if (m[1]) {
    const ends = (l) => {
      const c = FENCE_END.exec(l);
      return !!c && c[1][0] === m[1][0] && c[1].length >= m[1].length;
    };
    return { ends, closed: false };
  }
  if (m[2]) {
    const close = `</${m[2].toLowerCase()}>`;
    const ends = (l) => l.toLowerCase().includes(close);
    return { ends, closed: ends(rest) };
  }
  const ends = (l) => MATH_END.test(l);
  return { ends, closed: ends(rest) };
}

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
 * `text` with each paragraph's and list item's soft-wrapped lines joined by a space. Fenced code, math and raw HTML
 * blocks, indented code, tables, headings, definitions, HTML and quotes keep their lines; a blank line, a hard break or
 * a line that starts a block ends the run. A list item's continuation lines join the item. Pure.
 */
export function unwrapMarkdown(text) {
  const out = [];
  let raw = null; // the open raw block's end test
  let open = false; // the last line out is a paragraph or list-item line the next may continue
  for (const line of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    if (raw) {
      out.push(line);
      if (raw(line)) raw = null;
      continue;
    }
    const block = line.trim() ? rawBlock(line) : null;
    if (block) {
      if (!block.closed) raw = block.ends;
      out.push(line);
      open = false;
      continue;
    }
    // A blank line, or indented code: a line 4 or more columns in that no paragraph or list-item line runs on to (after
    // a blank line, a block, another code line or at the start), in a list item or not.
    if (!line.trim() || (!open && indentOf(line) >= 4) || STANDALONE.test(line)) {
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
