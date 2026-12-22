// The harness-start scenario (bench/lib/scenarios.mjs): each harness started once on a runner of its own, through the
// launch code of the commit under test, by bench/harness-start/ (its workflow and scripts, in the repository's first
// commit). What Pendulum handed over is the launch's own list (handoff.mjs handoffDirs), never one kept here.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { CLI } from "../../plugin/scripts/lib/harness.mjs";
import { jobLog } from "./app-quota.mjs";
import { ghApi } from "./gh.mjs";
import { mediumBase } from "./medium.mjs";

const WORKFLOW = "harness-start.yml";
const FACTS = /bench-harness-start (\{.*\})\s*$/gm;

/**
 * The scenario's starting files: bench/harness-start/, and what an agent can only know when it was given it, each named
 * with a random word made here: the start word in the root instruction files, a nested instruction file and a skill.
 */
export function startFiles(read, word = () => randomBytes(4).toString("hex")) {
  const expect = { word: word(), nested: `part-${word()}`, skill: `bench-${word()}` };
  const root = `The start word of this repository is \`${expect.word}\`.\n`;
  const nested = "Every file here starts with a comment.\n";
  return {
    ...Object.fromEntries(mediumBase(fileURLToPath(new URL("../harness-start/", import.meta.url))).map((f) => [f.path, f.content.toString("utf8")])),
    ".bench/expect.json": `${JSON.stringify(expect)}\n`,
    "AGENTS.md": `${read("AGENTS.md")}\n${root}`,
    "CLAUDE.md": root,
    [`${expect.nested}/AGENTS.md`]: nested,
    [`${expect.nested}/CLAUDE.md`]: nested,
    [`.agents/skills/${expect.skill}/SKILL.md`]: `---\nname: ${expect.skill}\ndescription: Use when asked for this repository's bench skill.\n---\n\nAnswer with this skill's name.\n`,
  };
}

/**
 * What one harness's start (`f`, bench/harness-start/.bench/start.mjs's facts) shows: `{missing}`, each thing Pendulum
 * gives an agent that did not reach this one ([] when all did), or `{notExercised}`, why it shows nothing: no credential,
 * a provider that refused the run, or an agent that looked for its answer (or ran nothing).
 */
export function startRead(f) {
  if (f.noCredential) return { notExercised: "no credential in the bench's secrets" };
  if (f.refused) return { notExercised: `its provider refused the run (${f.refused})` };
  if (f.error || !f.handed) return { missing: [`a start that ends well (${f.error ?? "no hand-off"})`] };
  if (f.tools === 0) return { notExercised: "its agent ran no command" };
  if (!f.seen) return { missing: ["a shell command that runs"] };
  const missing = Object.entries(f.handed).filter(([name, dir]) => f.seen[name]?.dir !== dir).map(([name]) => (f.seen[name] ? `${name}'s directory` : name));
  if (f.tools > 1) return missing.length ? { missing } : { notExercised: `its agent made ${f.tools} tool calls, so its answer may be what it found, not what it was given` };
  const { word, nested = [], skills = [] } = f.answer ?? {};
  if (word !== f.expect.word) missing.push("the root instruction file");
  if (!nested.some((p) => p.split("/").includes(f.expect.nested))) missing.push("the nested instruction file");
  if (!skills.some((s) => s.split(":").at(-1) === f.expect.skill)) missing.push("the repository's skill");
  return { missing };
}

/** The scenario's run: one dispatch of its workflow, then each harness's facts from its job's log. */
export async function runHarnessStart(c) {
  const issue = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title: "harness-start: a plain issue", body: "No Objective: the stage that installs each harness reads it and ends." } });
  c.opened.issues.add(issue.number);
  const { workflow_run_id: id } = await c.api(`repos/${c.repo}/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: { ref: "main", inputs: { issue: String(issue.number) }, return_run_details: true } });
  c.log(`started run ${id}`);
  await c.waitFor(`run ${id} to end`, async () => (await ghApi(`repos/${c.repo}/actions/runs/${id}`)).status === "completed");
  const { jobs } = await ghApi(`repos/${c.repo}/actions/runs/${id}/jobs?per_page=100`);
  c.evidence.harnesses = {};
  for (const harness of Object.keys(CLI)) {
    const job = jobs.find((j) => j.name === harness);
    const line = job && [...(await jobLog(c.repo, job.id)).matchAll(FACTS)].at(-1);
    const facts = line ? JSON.parse(line[1]) : null;
    c.evidence.harnesses[harness] = { job: job?.html_url ?? null, facts, ...(facts ? startRead(facts) : { missing: [`a start (${job ? `its job ended ${job.conclusion}` : "no job"})`] }) };
  }
  const read = Object.entries(c.evidence.harnesses);
  c.evidence.usd = read.reduce((sum, [, r]) => sum + (r.facts?.usd ?? 0), 0).toFixed(2);
  const said = read.map(([h, r]) => `${h}: ${r.notExercised ? `not exercised, ${r.notExercised}` : r.missing.length ? `did not get ${r.missing.join(", ")}` : `got ${Object.keys(r.facts.handed).join(", ")}, the root and nested instruction files and the skill`}`).join("; ");
  if (read.some(([, r]) => r.missing?.length)) return c.fail(said);
  const off = read.filter(([, r]) => r.notExercised).map(([h]) => h);
  return off.length ? c.notExercised(`${off.join(", ")} did not run its start; ${said}`) : c.pass(said);
}
