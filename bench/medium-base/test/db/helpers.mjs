// A fresh schema for each database test: its own tables with every migration applied, dropped when the test ends, so
// tests never see each other's rows. Needs DATABASE_URL, a Postgres with pgvector (AGENTS.md, Tests).
import { randomBytes } from "node:crypto";
import { connect, migrate } from "../../src/db.mjs";

/** A client whose search_path is a new schema (then public, for pgvector) with every migration applied; gone after `t`. */
export async function freshSchema(t) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: npm run test:db needs a Postgres with pgvector (AGENTS.md, Tests)");
  const client = await connect();
  const schema = `test_${randomBytes(6).toString("hex")}`;
  t.after(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}, public`);
  await migrate(client);
  return client;
}
