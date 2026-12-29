import { jsonObject } from "./logic.mjs";
import { PM_RECURSIVE, commandInfo, commandRefs, fileGlob, simpleCommand } from "./shell.mjs";

/** Follow package scripts without executing them. A workspace selector alone can name just one package. */
export async function fixedSelection(command, read) {
  const pending = new Map([[command, false]]);
  const packages = new Map();
  for (const [line, parentTests] of pending) {
    const cmd = simpleCommand(line, { packageScript: line !== command });
    if (!cmd) continue;
    const last = line.slice(cmd.pos, cmd.end);
    const tests = parentTests || commandInfo(last).tests;
    if (fileGlob(cmd.args.at(-1))) {
      return { tests, why: "a fixed file glob selects files before the test arguments", fix: "remove the fixed glob from the script and let the runner discover files when no file or filter is supplied" };
    }
    const { scripts } = commandRefs(last);
    for (const { pkg, name, lifecycle } of scripts) {
      if (lifecycle) continue;
      if (pkg === "*") {
        if (cmd.args.some((w) => PM_RECURSIVE.has(w.value))) return { tests, why: "it runs across workspace packages", fix: "let the script take a test file and run only its package, and every package when none is named" };
        continue;
      }
      if (!packages.has(pkg)) packages.set(pkg, jsonObject(await read(pkg))?.scripts);
      const script = packages.get(pkg)?.[name];
      if (typeof script === "string") pending.set(script, tests);
    }
  }
  return null;
}
