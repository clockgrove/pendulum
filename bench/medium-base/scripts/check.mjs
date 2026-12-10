// `npm run check`, before the unit tests: the database tests parse (node --check), so a syntax error in one shows
// without a database. The unit tests load everything else.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

const files = readdirSync("test/db").filter((f) => f.endsWith(".mjs")).map((f) => `test/db/${f}`);
const failed = files.filter((f) => spawnSync(process.execPath, ["--check", f], { stdio: "inherit" }).status !== 0);
if (failed.length) {
  process.stderr.write(`check: ${failed.join(", ")} did not parse\n`);
  process.exit(1);
}
