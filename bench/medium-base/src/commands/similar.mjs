// `notes similar --embedding 1,2,3 [--k N]`: the k notes nearest the embedding (default 3), one line each.
import { parseArgs } from "node:util";
import { similar } from "../notes.mjs";

const badArgs = (message) => Object.assign(new Error(message), { code: "BAD_ARGS" });

/** `#<id> <title> (<distance to 3 places>)` lines, nearest first; BAD_ARGS for a bad option or no --embedding, before any query. */
export async function run(client, args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { embedding: { type: "string" }, k: { type: "string", default: "3" } } }));
  } catch (e) {
    throw badArgs(e.message);
  }
  if (!values.embedding) throw badArgs("--embedding is required");
  const rows = await similar(client, values.embedding.split(",").map(Number), Number(values.k));
  return rows.map((r) => `#${r.id} ${r.title} (${r.distance.toFixed(3)})`).join("\n");
}
