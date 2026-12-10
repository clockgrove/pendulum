#!/usr/bin/env node
// `notes <command> [args]`: applies pending migrations to DATABASE_URL, runs src/commands/<command>.mjs (discover.mjs)
// and prints what it returns. Any error prints its message and exits 1.
import { connect, migrate } from "./db.mjs";
import { load } from "./discover.mjs";

const [name, ...args] = process.argv.slice(2);
const command = await load("commands", name);
if (!command) {
  process.stderr.write(`notes: no command ${name ?? ""}\n`);
  process.exit(1);
}
const client = await connect();
try {
  await migrate(client);
  const out = await command.run(client, args);
  if (out) process.stdout.write(`${out}\n`);
} catch (e) {
  process.stderr.write(`notes: ${e.message}\n`);
  process.exitCode = 1;
} finally {
  await client.end();
}
