#!/usr/bin/env node
/**
 * `node bench/review-defects.mjs --out DIR`: build the public labelled review set, for bench/review-replay.mjs.
 *
 * Each case in bench/review-defects/cases.json is one change to the notes CLI (bench/medium-base/), kept as
 * `<id>.patch` beside it: it meets its acceptance entries and its own tests pass, and it carries one labelled defect
 * that no acceptance entry names: a break of the base's AGENTS.md, or one of the reviewer's Pendulum review rules
 * (pendulum-review-pr reference.md). `clean` carries none, so its comments count as noise.
 *
 * Writes DIR/repo, a git repository whose `main` is the base and which holds one commit per case, and DIR/set, a
 * replay set whose seeded records are the cases. Then:
 *
 *   node bench/review-replay.mjs --set DIR/set --repo DIR/repo --seeded
 *
 * reviews each case with the pinned reviewer and scores it: a case is a hit when a comment sits on a file its label
 * names. Building calls no model and no network; the replay calls the reviewer model once per case.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { BASE_DIR } from "./lib/medium.mjs";

const CASES_DIR = fileURLToPath(new URL("./review-defects/", import.meta.url));

/** The cases: `{id, item, goal, criteria, defect}`, `defect` null on one that carries none. */
export const reviewDefectCases = () => JSON.parse(readFileSync(join(CASES_DIR, "cases.json"), "utf8"));

/**
 * Builds the set under `out` (see the header) and returns its records, each `{id, candidate: {base, commit}, labels}`
 * among the fields bench/review-replay.mjs reads.
 */
export function buildReviewDefects(out) {
  const repo = join(out, "repo");
  const set = join(out, "set");
  for (const d of [repo, join(set, "records"), join(set, "seeded", "records"), join(set, "inputs")]) mkdirSync(d, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.invalid", "-c", "commit.gpgsign=false", "-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  cpSync(BASE_DIR, repo, { recursive: true, filter: (src) => !src.split(/[\\/]/).includes("node_modules") });
  git("add", "-A");
  git("commit", "-q", "-m", "The notes CLI");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(set, "labels.json"), "{}\n");
  return reviewDefectCases().map((c, i) => {
    git("checkout", "-q", "--detach", base);
    git("apply", "--index", join(CASES_DIR, `${c.id}.patch`));
    git("commit", "-q", "-m", c.item);
    const commit = git("rev-parse", "HEAD");
    // The commit stays reachable for the replay's worktrees.
    git("branch", "-f", `case/${c.id}`, commit);
    const objective = i + 1;
    const defects = c.defect ? [{ id: c.id, criteria: [], rule: c.defect.rule, description: c.defect.description, evidence: c.defect.evidence }] : [];
    const record = { id: c.id, objective, item: c.item, criteria: c.criteria, candidate: { base, commit }, validation: { results: [] }, seeded: { description: c.defect?.description ?? "No planted defect." }, labels: { refusals: [], defects } };
    writeFileSync(join(set, "seeded", "records", `${c.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
    writeFileSync(join(set, "inputs", `${objective}.json`), `${JSON.stringify({ shown: { blocks: [{ kind: "heading", level: 1, text: "Goal" }, { kind: "text", text: c.goal }] } }, null, 2)}\n`);
    return record;
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  if (!values.out) {
    process.stderr.write("Give --out DIR. See the header of bench/review-defects.mjs.\n");
    process.exit(64);
  }
  const out = resolve(values.out);
  const records = buildReviewDefects(out);
  process.stdout.write(`${records.length} cases in ${out}\nnode bench/review-replay.mjs --set ${join(out, "set")} --repo ${join(out, "repo")} --seeded\n`);
}
