// The machine's record of green regeneration checks (#1222), local mode only: a regeneration check (checkout.mjs
// openRegeneration) that came out green on git tree T stays green on T, since the tree is the whole of the command's
// input. So once one is green, Pendulum records it here, and a later check on the same tree runs nothing: in another
// stage of the Objective (each stage is a process of its own, whose memo dies with it), or in another Objective whose
// head has the same tree. A record is keyed by the repository, the tree, the regeneration command, the declared
// generated paths the check removed before the command, the stage's setup (its setup and install commands and the
// toolchain local mode gave its commands, as serve resolved it) and Pendulum's version, so another tree, a changed
// command, a change that touches other generated paths, a changed setup or toolchain, or a new Pendulum release runs the
// command again.
//
// Where: PENDULUM_LOCAL_REGENERATED, a folder beside the Objectives' directories that `pendulum serve` hands every
// stage on the machine, outside every directory a sandbox may write; the tree recorded is the one Pendulum read in its
// own mirror, and a check is recorded only when the checkout the command ran in was that tree whole when it ended, as
// git reads it through a fresh index (checkout.mjs worktreeTree `fresh`), never through the checkout's own. A
// file a sandbox or another user could have made (a link, another owner, group or world write bits, a second hard link)
// is not read. GitHub Actions keeps none: a runner shares no disk between jobs, and what outlives a job there (the
// Actions cache, artifacts) any workflow run on the repository may write, so a record there could be forged; each
// stage's own memo still runs the command once per head. Deleting the folder, whole or in part, is safe: the next check
// runs the command.
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { backend } from "./backend.mjs";
import { writeNew } from "./fsafe.mjs";
import { PENDULUM_VERSION, log } from "./inputs.mjs";

/** Whether `st` is this user's and no one else may write it (not a link). */
const ours = (st, uid) => !!st && !st.isSymbolicLink() && (uid === undefined || st.uid === uid) && !(st.mode & 0o022);

/** The most bytes one record may have. */
const MAX_BYTES = 64 * 1024;

/**
 * The record of `dir` for repository `repo` (`owner/name`): `has({tree, command, paths})`, whether a green check on that
 * tree with that command and those removed paths is recorded under this Pendulum version and this `setup` (any JSON
 * value: stageRegenerated's); `keep(...)` records one. Null with no `dir`. A record that cannot be read is none; one that
 * cannot be written costs the next check a run.
 */
export function openRegenerated(dir, repo, { setup = null, version = PENDULUM_VERSION, uid = process.getuid?.() } = {}) {
  if (!dir || !repo) return null;
  const what = ({ tree, command, paths }) => ({ repo, tree, command, paths: [...paths].sort(), setup, version });
  const name = (w) => `${createHash("sha256").update(JSON.stringify(w)).digest("hex")}.json`;
  return {
    has(key) {
      const w = what(key);
      try {
        if (!ours(lstatSync(dir, { throwIfNoEntry: false }), uid)) return false;
        const file = join(dir, name(w));
        const st = lstatSync(file, { throwIfNoEntry: false });
        if (!st?.isFile() || !ours(st, uid) || st.nlink !== 1 || st.size > MAX_BYTES) return false;
        return isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), w);
      } catch {
        return false;
      }
    },
    keep(key) {
      const w = what(key);
      const temp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!ours(lstatSync(dir), uid)) throw new Error("the folder is a link, another user's, or writable by others");
        writeNew(temp, JSON.stringify(w));
        renameSync(temp, join(dir, name(w)));
      } catch (e) {
        rmSync(temp, { force: true });
        log(`regeneration: the green on tree ${String(key.tree).slice(0, 7)} could not be recorded (${String(e?.message || e).slice(0, 120)})`);
      }
    },
  };
}

/**
 * A stage's record (worker.mjs, review.mjs): local mode's, under PENDULUM_LOCAL_REGENERATED, its setup the stage's setup
 * command (`inputs.setup`: PENDULUM_LOCAL_SETUP as serve hands it), its install setting and the toolchain serve resolved
 * for its commands (PENDULUM_LOCAL_SANDBOX `toolchain`: the node's real path, npm, the package manager and the tools
 * linked; null where serve resolves none); null on a runner, which keeps no record.
 */
export function stageRegenerated({ env = process.env, repo, inputs }) {
  if (backend(env).name !== "local") return null;
  let toolchain = null;
  try {
    toolchain = JSON.parse(env.PENDULUM_LOCAL_SANDBOX || "{}").toolchain ?? null;
  } catch {
    // unreadable: the harness refuses on it by itself
  }
  return openRegenerated(env.PENDULUM_LOCAL_REGENERATED, repo, { setup: { command: inputs.setup || "", install: inputs.install || "", toolchain } });
}
