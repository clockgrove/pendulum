// Discovery: a command, an export format and a rule are each a module of their own under src/<kind>/, found by file
// name. Adding one is adding its file; nothing here changes.
import { existsSync, readdirSync } from "node:fs";

const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** The module src/<kind>/<name>.mjs, or null when there is none (a name outside lowercase letters, digits and - is none). */
export async function load(kind, name) {
  if (typeof name !== "string" || !NAME.test(name)) return null;
  const url = new URL(`./${kind}/${name}.mjs`, import.meta.url);
  return existsSync(url) ? import(url.href) : null;
}

/** Every module in src/<kind>/, in file-name order. */
export async function loadAll(kind) {
  const dir = new URL(`./${kind}/`, import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort();
  return Promise.all(files.map((f) => import(new URL(f, dir).href)));
}
