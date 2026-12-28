/**
 * The blind pairwise review (#2224): the benchmark's own judge, frozen with
 * it like the grader, compares two runs' final trees on the Objective's
 * intent and on code quality. A grade says the criteria are met; this says
 * which result a person who owns the intent would rather have.
 *
 * Judge contract (bench/README.md#Pairwise judge): `definition.judge = {
 * command, timeoutMinutes }`. The command runs in a shell, its working
 * directory holding the pair, with BENCH_TREE_A and BENCH_TREE_B (the two
 * final trees), BENCH_OBJECTIVE (the Objective's text), BENCH_DEFINITION and
 * BENCH_OUT in its environment. It writes `{ judgeVersion, intent, quality,
 * reasons }` to BENCH_OUT, `intent` and `quality` each `A`, `B` or `tie`.
 *
 * Blind: which run is A comes from a hash of the two run ids, never from
 * which is the candidate. The trees are fresh checkouts without their Git
 * history, and the Objective and the definition are copies in the pair's
 * directory, so nothing the judge is given names a run, a Pendulum version,
 * a group or a date. bench/judge.mjs unblinds the answers.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CHOICES } from "./definition.mjs";
import { checkoutInto, runCommand } from "./grade.mjs";

/** What a pair is judged on. */
const ASPECTS = ["intent", "quality"];
/** The definition's fields that name groups and runs: left out of the judge's copy. */
const UNBLINDING = ["baseline", "judgeCalibration"];

/** A pair's key: a hash of its two run ids, whichever order they come in. */
function pairKey(x, y) {
  return createHash("sha256").update([x, y].sort().join("\n")).digest("hex");
}

/**
 * The pair's blind order, [A, B]: decided by a hash of the two run ids, so
 * the same pair is always in the same order and the order never says which
 * run is the candidate.
 */
export function blindOrder(x, y) {
  const [first, second] = [x, y].sort();
  return Number.parseInt(pairKey(x, y).slice(0, 2), 16) % 2
    ? [second, first]
    : [first, second];
}

/** The bench home's graders/, beside the definition's benchmarks/: where its judge lives. */
const gradersOf = (definition) =>
  resolve(dirname(definition.file), "..", "graders");

/** What the judge wrote, checked; throws naming what is wrong. */
function judgeOutput(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`BENCH_OUT is not JSON: ${error.message}`, { cause: error });
  }
  if (typeof value?.judgeVersion !== "string" || !value.judgeVersion)
    throw new Error("BENCH_OUT has no judgeVersion");
  for (const aspect of ASPECTS)
    if (!CHOICES.includes(value[aspect]))
      throw new Error(`BENCH_OUT's ${aspect} must be ${CHOICES.join(", ")}`);
  return {
    judgeVersion: value.judgeVersion,
    intent: value.intent,
    quality: value.quality,
    reasons: value.reasons ?? null,
  };
}

/**
 * The definition's judge on trees A and B (each `{ repo, commit,
 * objective }`). The pair's directory, removed after,
 * holds A/ and B/ (fresh checkouts without .git), objective.md, a copy of
 * the definition without the fields that name groups and runs (beside a
 * link to the bench home's graders/, so a judge finds its files as a
 * grader does), and BENCH_OUT. Returns what the judge chose, or `error`.
 */
export async function runJudge(definition, a, b) {
  const { command, timeoutMinutes } = definition.judge;
  const root = mkdtempSync(join(tmpdir(), "bench-judge-"));
  try {
    const trees = {};
    for (const [side, source] of [
      ["A", a],
      ["B", b],
    ]) {
      trees[side] = join(root, side);
      try {
        checkoutInto(source.repo, source.commit, trees[side]);
      } catch (error) {
        return { error: error.message };
      }
      // Its history names the run's repository, dates and Pendulum's commits.
      rmSync(join(trees[side], ".git"), { recursive: true, force: true });
    }
    if (readFileSync(a.objective, "utf8") !== readFileSync(b.objective, "utf8"))
      return { error: "the two runs' saved Objectives differ" };
    const objective = join(root, "objective.md");
    copyFileSync(a.objective, objective);
    const blinded = JSON.parse(readFileSync(definition.file, "utf8"));
    for (const field of UNBLINDING) delete blinded[field];
    mkdirSync(join(root, "benchmarks"));
    const copy = join(root, "benchmarks", basename(definition.file));
    writeFileSync(copy, `${JSON.stringify(blinded, null, 2)}\n`);
    const graders = gradersOf(definition);
    if (existsSync(graders)) symlinkSync(graders, join(root, "graders"));
    const out = join(root, "judgment.json");
    const run = await runCommand(command, {
      cwd: root,
      env: {
        // Not where compare was started, which may be a run's directory.
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !["PWD", "OLDPWD"].includes(name),
          ),
        ),
        BENCH_TREE_A: trees.A,
        BENCH_TREE_B: trees.B,
        BENCH_OBJECTIVE: objective,
        BENCH_DEFINITION: copy,
        BENCH_OUT: out,
      },
      timeoutMs: timeoutMinutes * 60_000,
    });
    const tail = run.output.trim() ? `: ${run.output.trim()}` : "";
    if (run.timedOut)
      return {
        error: `the judge timed out after ${timeoutMinutes} min${tail}`,
      };
    if (run.code !== 0)
      return {
        error: `the judge exited ${run.code ?? run.signal ?? "without a code"}${tail}`,
      };
    try {
      return judgeOutput(readFileSync(out, "utf8"));
    } catch (error) {
      return {
        error:
          error.code === "ENOENT"
            ? "the judge wrote nothing to BENCH_OUT"
            : error.message,
      };
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
