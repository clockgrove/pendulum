// The sealed start (#1371). On Actions and in a cloud sandbox VM, Pendulum's credentials (the App's key, minted tokens,
// model credentials) reach its processes on a pipe, never in the environment a process starts with: that environment
// stays readable in /proc/<pid>/environ for the process's whole life, to every process of the same uid, which the
// repository's setup command and whatever it starts are. scripts/sealed.sh (a job step, a sandbox stage's start) and
// lib/sealed.mjs forkSealed (a sandbox stage's worker) write the names scrubbedEnv keeps from every child as one JSON
// object to a pipe and name its descriptor in SEALED_FD; this module, the first import of every entry script, reads it
// once, closes it and sets each name in process.env, which is this process's memory and no part of what /proc shows.
// What this does not do: it separates nothing. Setup still runs as the same user, with sudo where the runner has it,
// so it can read any process's memory as root, change later steps through GITHUB_ENV and GITHUB_PATH, or rewrite the
// Action's own files; and the launching shell holds the names for a fraction of a second (scripts/sealed.sh).
// Nothing here imports Pendulum's own modules: it runs before any of them reads the environment.
import { closeSync, readFileSync } from "node:fs";

/** The variable naming the descriptor the sealed names arrive on. */
export const SEALED_FD = "PENDULUM_SEALED_FD";

/**
 * The sealed names read from the descriptor `env` names, set in `env`, and the descriptor closed: the names taken, or
 * null when the start was not sealed. A descriptor that does not carry one JSON object of strings throws: a process
 * started sealed never runs without what was sealed.
 */
export function openSealed(env = process.env) {
  const named = env[SEALED_FD];
  if (named === undefined) return null;
  delete env[SEALED_FD];
  const fd = Number(named);
  if (!Number.isInteger(fd) || fd < 3) throw new Error(`${SEALED_FD} names no descriptor`);
  let text;
  try {
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  const sealed = JSON.parse(text);
  if (!sealed || typeof sealed !== "object" || Array.isArray(sealed) || Object.values(sealed).some((v) => typeof v !== "string")) throw new Error("the sealed start carries no object of strings");
  Object.assign(env, sealed);
  return Object.keys(sealed);
}

openSealed();
