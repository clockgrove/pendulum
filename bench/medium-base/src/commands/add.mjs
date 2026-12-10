// `notes add --title T [--tag X]... [--embedding 1,2,3]`: stores a note once every rule passes.
import { parseArgs } from "node:util";
import { add } from "../notes.mjs";

const badArgs = (message) => Object.assign(new Error(message), { code: "BAD_ARGS" });

/** `#<id>` of the stored note; BAD_ARGS for a bad option, before any query; a broken rule throws with its code. */
export async function run(client, args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { title: { type: "string" }, tag: { type: "string", multiple: true }, embedding: { type: "string" } } }));
  } catch (e) {
    throw badArgs(e.message);
  }
  const note = await add(client, { title: values.title, tags: values.tag ?? [], embedding: values.embedding ? values.embedding.split(",").map(Number) : null });
  return `#${note.id}`;
}
