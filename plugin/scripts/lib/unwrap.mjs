// GitHub renders a single newline inside an issue body, a comment or a PR body as a line break, so Markdown written
// hard-wrapped at a column (as a repository's docs often are, and the agents that read them copy) shows broken
// mid-sentence lines there. unwrapMarkdown joins the lines of each paragraph and list item into one, the way CommonMark
// itself reads them, and leaves every other construct as written.

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
// A line that starts a block of its own, so it never joins the line above: a heading, a list item, a table row, a quote,
// HTML (an HTML comment included), a fence, a thematic break or a setext underline.
const STARTS_BLOCK = /^\s{0,3}(#{1,6}(\s|$)|[-*+]\s|\d{1,9}[.)]\s|\||>|<|(`{3,}|~{3,})|([-*_])(\s*\4){2,}\s*$|=+\s*$|-+\s*$)/;
const LIST_ITEM = /^\s{0,3}([-*+]|\d{1,9}[.)])\s/;
// A hard break: two trailing spaces or a backslash.
const HARD_BREAK = /( {2,}|\\)$/;

/**
 * `text` with each paragraph's and list item's soft-wrapped lines joined by a space. Fenced code, tables, headings, HTML
 * and quotes keep their lines; a blank line, a hard break or a line that starts a block ends the run. A list item's
 * indented continuation lines join the item. Pure.
 */
export function unwrapMarkdown(text) {
  const out = [];
  let fence = null;
  let open = false; // the last line out is a paragraph or list-item line the next may continue
  for (const line of String(text ?? "").split("\n")) {
    const f = FENCE.exec(line);
    if (fence) {
      out.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.slice(f[0].length).trim()) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      out.push(line);
      open = false;
      continue;
    }
    if (!line.trim()) {
      out.push(line);
      open = false;
      continue;
    }
    const starts = STARTS_BLOCK.test(line);
    if (open && !starts) out[out.length - 1] = `${out[out.length - 1].trimEnd()} ${line.trim()}`;
    else out.push(line);
    // Only a paragraph or a list item runs on to the next line; every other block that starts a line ends there.
    open = (!starts || LIST_ITEM.test(line)) && !HARD_BREAK.test(out[out.length - 1]);
  }
  return out.join("\n");
}
