// The database: a pg client on DATABASE_URL, and the migrations in migrations/, applied in file-name order, each once.
// The only module that imports pg, so nothing else needs an install.
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

/** A connected client on `url` (DATABASE_URL by default). */
export async function connect(url = process.env.DATABASE_URL) {
  if (!url) throw Object.assign(new Error("DATABASE_URL is not set"), { code: "NO_DATABASE" });
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/**
 * Applies each migration not yet applied, in file-name order, each in its own transaction, into the client's first
 * search_path schema; pgvector's extension lives in public. Returns the names it applied.
 */
export async function migrate(client) {
  await client.query("CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public");
  await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)");
  const done = new Set((await client.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  const applied = [];
  for (const name of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    await client.query("BEGIN");
    try {
      await client.query(readFileSync(new URL(name, MIGRATIONS), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    }
    applied.push(name);
  }
  return applied;
}
