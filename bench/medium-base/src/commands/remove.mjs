// `notes remove <id>`: removes one note.
import { remove } from "../notes.mjs";

/** `removed #<id>`, or `no note #<id>`; BAD_ID when args[0] does not read as an integer, before any query. */
export async function run(client, args) {
  const id = Number(args[0]);
  if (!Number.isInteger(id)) throw Object.assign(new Error(`not a note id: ${args[0]}`), { code: "BAD_ID" });
  return (await remove(client, id)) ? `removed #${args[0]}` : `no note #${args[0]}`;
}
