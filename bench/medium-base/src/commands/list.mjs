// `notes list [--format NAME]`: every note, newest first, in the export format src/export/NAME.mjs (discover.mjs;
// default table).
import { parseArgs } from "node:util";
import { load } from "../discover.mjs";
import { list } from "../notes.mjs";

const badArgs = (message) => Object.assign(new Error(message), { code: "BAD_ARGS" });

/** The notes in the chosen format; BAD_ARGS for a bad option or a format with no module, before any query. */
export async function run(client, args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { format: { type: "string", default: "table" } } }));
  } catch (e) {
    throw badArgs(e.message);
  }
  const exporter = await load("export", values.format);
  if (!exporter) throw badArgs(`no export format ${values.format}`);
  return exporter.format(await list(client));
}
