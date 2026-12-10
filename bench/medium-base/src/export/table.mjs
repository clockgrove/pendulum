// `notes list` (the default format): one line per note, `#<id> <title> [<tags joined by ", ">]`.

/** One line per row, in their order, joined by newlines with no trailing newline; an empty list gives "". */
export function format(rows) {
  return rows.map((r) => `#${r.id} ${r.title} [${r.tags.join(", ")}]`).join("\n");
}
