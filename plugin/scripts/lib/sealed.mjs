// What a sealed start seals, and the two ways one is made (lib/sealed-env.mjs reads it): scripts/sealed.sh, which runs
// this file for the names and their values and replaces itself with the entry script, and forkSealed.
import { fork } from "node:child_process";
import { realpathSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { scrubbedEnv } from "./harness.mjs";
import { SEALED_FD } from "./sealed-env.mjs";

/**
 * `env` in two: `open`, what any child may start with (scrubbedEnv: one decision for what a child never sees), and
 * `sealed`, every other name, which reaches a Pendulum process on a pipe and no process's start environment.
 */
export function sealedSplit(env = process.env) {
  const open = scrubbedEnv(env);
  delete open[SEALED_FD];
  const sealed = Object.fromEntries(Object.entries(env).filter(([k, v]) => !(k in open) && k !== SEALED_FD && typeof v === "string"));
  return { open, sealed };
}

/**
 * child_process.fork of a Pendulum entry script with `env` sealed: the child starts with sealedSplit's `open` names,
 * and reads the `sealed` ones from a pipe of its own (the descriptor after `stdio`'s), written here and closed.
 */
export function forkSealed(script, args, { env, stdio, ...rest }) {
  const { open, sealed } = sealedSplit(env);
  const child = fork(script, args, { ...rest, env: { ...open, [SEALED_FD]: String(stdio.length) }, stdio: [...stdio, "pipe"] });
  // A child that ends before it reads closes the pipe: its exit is the caller's to see (`exit`), never a throw here.
  child.stdio[stdio.length].on("error", () => {}).end(JSON.stringify(sealed));
  return child;
}

// `node sealed.mjs 4>&1 1>&2`, for scripts/sealed.sh: the sealed names on one line, their JSON on the next, on descriptor
// 4 so no log line of a module it loads can land between them (#1408). Every name scrubbedEnv removes is one of its own
// lists' or patterns', so each is a plain name a shell can unset.
// By its real path: the plugin may be reached through a link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const { sealed } = sealedSplit(process.env);
  writeSync(4, `${Object.keys(sealed).join(" ")}\n${JSON.stringify(sealed)}\n`);
}
