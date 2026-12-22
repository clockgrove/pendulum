// The one command the harness-start scenario's agent runs: which PENDULUM_* variables its shell has, and which of them
// name a directory it can read, written to seen.json in the working directory. No value goes there but a directory's path.
import { readdirSync, writeFileSync } from "node:fs";

const seen = {};
for (const [name, value] of Object.entries(process.env)) {
  if (!name.startsWith("PENDULUM_")) continue;
  try {
    readdirSync(value);
    seen[name] = { dir: value };
  } catch {
    seen[name] = {};
  }
}
writeFileSync("seen.json", JSON.stringify(seen));
