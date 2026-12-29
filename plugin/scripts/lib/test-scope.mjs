import { jsonObject } from "./logic.mjs";
import { PM_RECURSIVE, commandRefs, fileGlob, simpleCommand } from "./shell.mjs";

/** Follow package scripts without executing them. A workspace selector alone can name just one package. */
export async function fixedSelection(command, read) {
  const pending = new Set([command]);
  const packages = new Map();
  for (const line of pending) {
    const cmd = simpleCommand(line);
    if (!cmd) continue;
    if (fileGlob(cmd.args.at(-1))) {
      return { why: "a fixed file glob selects files before the test arguments", fix: "remove the fixed glob from the script and let the runner discover files when no file or filter is supplied" };
    }
    const { scripts } = commandRefs(line);
    for (const { pkg, name, lifecycle } of scripts) {
      if (lifecycle) continue;
      if (pkg === "*") {
        if (cmd.args.some((w) => PM_RECURSIVE.has(w.value))) return { why: "it runs across workspace packages", fix: "run the script in one package and pass the file or filter through to its test runner" };
        continue;
      }
      if (!packages.has(pkg)) packages.set(pkg, jsonObject(await read(pkg))?.scripts);
      const script = packages.get(pkg)?.[name];
      if (typeof script === "string") pending.add(script);
    }
  }
  return null;
}
