// `notes list --format json`: the rows as one JSON array of `{ id, title, tags }`.

/** The rows, in their order, as JSON; an empty list gives `[]`. */
export function format(rows) {
  return JSON.stringify(rows.map(({ id, title, tags }) => ({ id, title, tags })));
}
