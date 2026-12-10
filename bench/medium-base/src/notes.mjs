// The notes store. Every function takes a connected client first (src/db.mjs connect, or test/db/helpers.mjs freshSchema).
import { enforce } from "./rules.mjs";

/** pgvector's text form of a list of numbers: [1,2,3]. */
export const vectorText = (numbers) => `[${numbers.join(",")}]`;

/** Stores a note once every rule passes (src/rules.mjs); the stored row as `{ id, title, tags }`. */
export async function add(client, { title, tags = [], embedding = null } = {}) {
  await enforce({ title, tags, embedding });
  const { rows } = await client.query("INSERT INTO notes (title, tags, embedding) VALUES ($1, $2, $3::vector) RETURNING id, title, tags", [title, tags, embedding ? vectorText(embedding) : null]);
  return rows[0];
}

/** Every note as `{ id, title, tags }`, newest first: ids grow with each add, so the highest id is the newest. */
export async function list(client) {
  return (await client.query("SELECT id, title, tags FROM notes ORDER BY id DESC")).rows;
}

/** Removes note `id`; true when there was one. */
export async function remove(client, id) {
  return (await client.query("DELETE FROM notes WHERE id = $1", [id])).rowCount > 0;
}

/** The `k` notes with an embedding nearest `embedding` (Euclidean, pgvector's <->), ties by id: `{ id, title, distance }`. */
export async function similar(client, embedding, k) {
  const sql = "SELECT id, title, embedding <-> $1::vector AS distance FROM notes WHERE embedding IS NOT NULL ORDER BY distance, id LIMIT $2";
  return (await client.query(sql, [vectorText(embedding), k])).rows;
}
