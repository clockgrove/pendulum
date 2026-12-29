// The answer-summary scenario (bench/lib/scenarios.mjs): the review stage's own readers and writers of its answers, of
// the commit under test, run in this process on a real pull request, each stage ended right after its first write, with
// that write's answer lost. No model runs: the answers and their verdicts are given. Every write is the operator's gh
// login's, which is also the person's who opens a thread and reopens one, as in local mode.
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ghLoginToken, repoOf } from "../../plugin/scripts/lib/github.mjs";
import { marker } from "../../plugin/scripts/lib/logic.mjs";
import { pluginAt } from "./render.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** More stages than any case has writes. */
const STAGES_MAX = 15;

/**
 * `send` (a fetch) that ends a stage at its first write: GitHub takes it, its answer is lost, and every later call fails.
 * `ended()`: whether that happened. A GraphQL query is no write.
 */
export function endingAtWrite(send) {
  let ended = false;
  const lost = () => new Response(JSON.stringify({ message: "bench: the stage ended" }), { status: 422, headers: { "content-type": "application/json" } });
  const isWrite = (method, url, body) => method !== "GET" && !(url.endsWith("/graphql") && !JSON.parse(body).query.trimStart().startsWith("mutation"));
  const fetch = async (url, init = {}) => {
    if (ended) return lost();
    const answer = await send(url, init);
    if (!answer.ok || !isWrite(init.method ?? "GET", String(url), init.body ?? "")) return answer;
    ended = true;
    return lost();
  };
  return { fetch, ended: () => ended };
}

/** The commit under test's own modules, from its plugin/ (render.mjs pluginAt). */
async function pluginModules(sha) {
  const at = await pluginAt(ROOT, sha);
  const [github, answers, check, session] = await Promise.all(["github", "answers", "finding-check", "session"].map((m) => import(pathToFileURL(join(at.plugin, "scripts", "lib", `${m}.mjs`)))));
  return { remove: at.remove, github, answers, check, session };
}

/**
 * One review stage's part with the findings (review.mjs's answer round), its worker and its check each a given answer:
 * what an earlier stage left is finished, answers with no verdict are judged, and the rest are answered and judged.
 * `did` counts the worker passes and the checks. Returns how many findings it had to do anything on.
 */
async function stage({ p, repo, issue, pr, opts, did }) {
  const at = { repo, issue, prNumber: pr.number, opts };
  const reviewIds = await p.session.ownReviewIds(repo, pr.number, issue, opts);
  const { open: listed, answers, threads } = await p.session.readOpenFindings(repo, pr.number, null, { ...opts, reviewIds, answers: await p.answers.readAnswers(repo, pr.number, opts) });
  const { resolved } = await p.check.settleOwed({ ...at, open: listed, answers, threads });
  const open = listed.filter((f) => !resolved.includes(f.id));
  const judge = async (findings) => {
    if (!findings.length) return;
    did.checks += 1;
    const each = (value) => new Map(findings.map((f) => [String(f.id), value]));
    await p.check.checkAnswers({ ...at, head: pr.head.sha, judged: { answered: findings, yes: each("the bench judged this answer fixed."), how: each("fixed-verdict"), unjudged: [], found: [], verdicts: [] } });
  };
  await judge(open.filter((f) => p.answers.answerDue(f) === "judge"));
  const toAnswer = open.filter((f) => p.answers.answerDue(f) === "answer");
  if (toAnswer.length) {
    did.workers += 1;
    const text = JSON.stringify(toAnswer.map((f) => ({ id: f.id, body: `Fixed (answer ${did.workers}).`, fixed: true })));
    await judge(await p.answers.postAnswers(repo, { prNumber: pr.number, issue, head: pr.head.sha, text, findings: toAnswer }, opts));
  }
  return listed.length;
}

/** Stages one after the other, each ended at its first write, until one writes nothing: `{ended, workers, checks}`. */
async function stagesToTheEnd(on) {
  const did = { workers: 0, checks: 0 };
  const real = globalThis.fetch;
  for (let ended = 0; ended < STAGES_MAX; ended += 1) {
    const f = endingAtWrite(real);
    globalThis.fetch = f.fetch;
    let failure = null;
    try {
      await stage({ ...on, did });
    } catch (e) {
      failure = e;
    } finally {
      globalThis.fetch = real;
    }
    if (!f.ended()) {
      if (failure) throw failure;
      return { ended, ...did };
    }
  }
  throw new Error(`the stages still wrote after ${STAGES_MAX}`);
}

/** A PR whose lines carry Pendulum's reviewer's findings and, with `person`, one line comment of a person's: `{issue, pr, ids}`. */
async function reviewedPr(c, { title, person }) {
  const { number: issue } = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title, body: "## Goal\n\nA note in notes/.\n" } });
  c.opened.issues.add(issue);
  const path = `notes/${issue}.md`;
  const pr = await c.directPr({ branch: `pendulum/${issue}`, path, edit: () => "one\ntwo\nthree\n", title, body: `Refs #${issue}` });
  const at = (line, body) => ({ path, line, side: "RIGHT", body });
  await c.api(`repos/${c.repo}/pulls/${pr.number}/reviews`, { method: "POST", body: { event: "COMMENT", commit_id: pr.head.sha, body: `${marker(issue, "review")}\nReviewed.`, comments: [at(1, "The first line is wrong."), at(2, "The second line is wrong.")] } });
  if (person) await c.api(`repos/${c.repo}/pulls/${pr.number}/comments`, { method: "POST", body: { ...at(3, "Please say why."), commit_id: pr.head.sha } });
  const roots = await c.api(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`);
  return { issue, pr, ids: roots.sort((a, b) => a.line - b.line).map((r) => r.id) };
}

/** What GitHub holds of the answers on a PR: its summaries, each thread's replies and whether it is resolved, and each newest answer. */
async function heldOn(c, p, { issue, pr, ids }) {
  const comments = await c.issueComments(pr.number);
  const lines = await c.api(`repos/${c.repo}/pulls/${pr.number}/comments?per_page=100`);
  const answers = p.answers.answersOf({ comments, lineComments: lines, trusted: () => true });
  const threads = await Promise.all(ids.map((id) => c.thread(pr.number, id)));
  return {
    summaries: comments.filter((x) => x.body.startsWith(`<!-- pendulum:${issue}:answers:`)).length,
    heads: ids.map((id) => answers.get(String(id))?.head),
    replies: ids.map((id) => lines.filter((r) => r.in_reply_to_id === id && r.body.startsWith("<!-- pendulum:")).length),
    resolved: threads.map((t) => t?.isResolved === true),
    settled: ids.map((id) => answers.get(String(id))?.settled === true),
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The scenario's cases on the kit `c` with the plugin `p`; each returns its checks, `[what must hold, whether it does]`. */
function casesOf(c, p, on) {
  let first;
  return {
    "a stage ended after each write": async () => {
      first = await reviewedPr(c, { title: "Two findings and a person's comment", person: true });
      const did = await stagesToTheEnd({ ...on, ...first });
      const held = await heldOn(c, p, first);
      c.evidence.stopped = { ...did, ...held };
      return [
        ["the stage was ended after each of its six writes", did.ended === 6],
        ["one worker pass and one check in all", did.workers === 1 && did.checks === 1],
        ["one summary", held.summaries === 1],
        ["no reply in a finding's thread, one in the person's", same(held.replies, [0, 0, 1])],
        ["the findings' threads are resolved, the person's is open", same(held.resolved, [true, true, false])],
        ["every answer is settled", held.settled.every(Boolean)],
      ];
    },
    "a person reopens a thread and replies": async () => {
      const [id] = first.ids;
      const thread = await c.thread(first.pr.number, id);
      await c.api(`repos/${c.repo}/pulls/${first.pr.number}/comments/${id}/replies`, { method: "POST", body: { body: "Not so: read it again." } });
      await c.mutate("mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", { id: thread.id });
      const { head } = first.pr;
      const { commit } = await c.api(`repos/${c.repo}/contents/notes/${first.issue}-answer.md`, { method: "PUT", body: { branch: head.ref, message: "Clarify the first line", content: Buffer.from("One means one.\n").toString("base64") } });
      const did = await stagesToTheEnd({ ...on, ...first, pr: { ...first.pr, head: commit } });
      const held = await heldOn(c, p, first);
      c.evidence.reopened = { ...did, ...held };
      return [
        ["one more worker pass and one more check", did.workers === 1 && did.checks === 1],
        ["still one summary, and no other reply", held.summaries === 1 && same(held.replies, [0, 0, 1])],
        ["only the reopened finding has an answer on the new head", same(held.heads, [commit.sha, head.sha, head.sha])],
        ["its thread is resolved again and its answer settled", held.resolved[0] && held.settled.every(Boolean)],
      ];
    },
    "a pull request answered in one reply each": async () => {
      const old = await reviewedPr(c, { title: "Answered in replies", person: false });
      const reply = (id, kind, body) => c.api(`repos/${c.repo}/pulls/${old.pr.number}/comments/${id}/replies`, { method: "POST", body: { body: `${marker(old.issue, kind, String(id))}\n${body}` } });
      await reply(old.ids[0], "reply", "Fixed.");
      await reply(old.ids[0], "resolved", "Pendulum: judged fixed.");
      await c.mutate("mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}", { id: (await c.thread(old.pr.number, old.ids[0])).id });
      await reply(old.ids[1], "reply", "Fixed too.");
      const did = await stagesToTheEnd({ ...on, ...old });
      const held = await heldOn(c, p, old);
      c.evidence.replied = { ...did, ...held };
      return [
        ["no worker pass, one check", did.workers === 0 && did.checks === 1],
        ["one summary, and no reply but the old ones", held.summaries === 1 && same(held.replies, [2, 1])],
        ["both threads are resolved and both answers settled", held.resolved.every(Boolean) && held.settled.every(Boolean)],
      ];
    },
  };
}

/** The scenario's run on the kit `c`, with the plugin of commit `sha`. */
export async function runAnswerSummary(c, { sha }) {
  await c.api(`repos/${c.repo}/actions/workflows/pendulum.yml/disable`, { method: "PUT" });
  const p = await pluginModules(sha);
  const failed = [];
  try {
    const opts = { token: ghLoginToken() };
    await p.github.primeSelf(opts);
    for (const [name, run] of Object.entries(casesOf(c, p, { p, repo: repoOf(c.repo), opts }))) {
      const off = (await run()).filter(([, ok]) => !ok).map(([what]) => what);
      c.log(`${name}: ${off.length ? `not so: ${off.join("; ")}` : "as it should be"}`);
      if (off.length) failed.push(`${name}: not so: ${off.join("; ")}`);
    }
  } finally {
    p.remove();
  }
  c.evidence.usd = 0;
  return failed.length ? c.fail(failed.join(" | ")) : c.pass("one summary per PR across heads, one worker pass per answer, a reopened thread answered again, old replies taken on");
}
