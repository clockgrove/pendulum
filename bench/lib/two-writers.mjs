// Exercise the pinned local writer on a bench repository.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { APP_ID } from "./fresh.mjs";
import { ghApi } from "./gh.mjs";
import { isPendulumApp, marker } from "../../plugin/scripts/lib/logic.mjs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { ACTIVE_LABEL } from "../../plugin/scripts/lib/active.mjs";
import { noticeMinter } from "../../plugin/scripts/lib/app-token.mjs";
import { ghLoginToken, repoOf } from "../../plugin/scripts/lib/github.mjs";
import { localApp } from "../../plugin/scripts/lib/local.mjs";
import { pluginAt } from "./render.mjs";

export const writerSetup = "PENDULUM_LOCAL_APP_ID and PENDULUM_LOCAL_APP_KEY for an App installed here with Issues write";
export function writerNeeds() {
  const { app, problem } = localApp();
  return app ? [] : [problem || writerSetup];
}

async function comment(c, n, create, change, graphql = null) {
  const list = `repos/${c.repo}/issues/${n}/comments`;
  const made = await create(list, "POST", { body: `Comment by ${c.login}` });
  const path = `repos/${c.repo}/issues/comments/${made.id}`;
  const edit = async (send, body) => {
    await send(path, "PATCH", { body });
    const read = await c.api(path);
    if (made.user.login !== c.login || read.user.login !== c.login || read.performed_via_github_app?.id !== made.performed_via_github_app?.id || read.body !== body) throw new Error(`comment ${made.id} on #${n} lost its author, App attribution or edit`);
  };
  await edit(change, `Edited on #${n}`);
  if (graphql) await edit(graphql, `Edited again on #${n}`);
  await change(path, "DELETE");
  if ((await c.issueComments(n)).some((x) => x.id === made.id)) throw new Error(`comment ${made.id} still on #${n}`);
}

async function display(c, n, change, actor, problems, add = change) {
  const path = `repos/${c.repo}/issues/${n}`;
  const added = await add(`${path}/labels`, "POST", { labels: [ACTIVE_LABEL] });
  if (!added.some((l) => l.name === ACTIVE_LABEL)) throw new Error(`label missing on #${n}`);
  await change(`${path}/labels/${encodeURIComponent(ACTIVE_LABEL)}`, "DELETE");
  const events = (await c.prEvents(n)).filter((e) => e.label?.name === ACTIVE_LABEL);
  for (const event of ["labeled", "unlabeled"]) {
    const who = events.findLast((e) => e.event === event)?.actor?.login;
    if (who !== actor) problems.push(`#${n} ${event} by ${who}, expected ${actor}`);
  }
}

export async function runTwoWriters(c) {
  const repo = repoOf(c.repo);
  const { app } = localApp();
  const notice = noticeMinter({ appId: app.id, privateKey: app.key, owner: repo.owner, repo: repo.name });
  const token = ghLoginToken();
  if (!token) return c.fail("gh gave no login token");
  const at = await pluginAt(join(import.meta.dirname, "../.."), c.pin);
  try {
    const load = (name) => import(pathToFileURL(join(at.plugin, "scripts/lib", `${name}.mjs`)));
    const [gh, { AppReader, setAppReader }] = await Promise.all([load("github"), load("app-reads")]);
    const reader = new AppReader({ repo: c.repo, login: () => token, notice });
    const minted = await reader.notice();
    const bot = `${minted.appSlug}[bot]`;
    setAppReader(reader);
    const title = "Two writers";
    const problems = [];
    const write = (...expected) => async (path, method, body) => {
      gh.takeCalls();
      const graphql = reader.heldNow("core");
      const answer = await c.write(path, () => gh.rest(path, { method, body, token }));
      const { writes, by } = gh.takeCalls();
      const actors = [...writes.keys()];
      if (!isDeepStrictEqual(actors, expected)) problems.push(`${method} ${path} expected ${expected}, got ${actors}`);
      if (method === "PATCH" && (by.has("graphql") !== graphql || by.has(gh.callPurpose(path, method)) === graphql)) problems.push(`${path} expected an edit through ${graphql ? "GraphQL" : "REST"}`);
      return answer;
    };
    const login = write("login");
    const change = write("app");
    // The pinned writer learns this number from the label refusal, before seeing a PR comment.
    const pr = await c.directPr({ branch: `scenario/writers-${c.stamp}`, path: "notes/writers.md", edit: () => title, title, body: title });
    Object.assign(c.evidence, { pr: pr.number, usd: 0 });
    await display(c, pr.number, login, c.login, problems, write("app", "login"));
    if (!reader.denied.has(pr.number)) problems.push(`no App permission refusal on #${pr.number}`);
    await comment(c, pr.number, login, login);

    const { number } = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title } });
    c.opened.issues.add(number);
    c.evidence.issue = number;
    await display(c, number, change, bot, problems);
    await comment(c, number, login, change, async (...args) => {
      reader.held.set("core", Infinity);
      try {
        return await change(...args);
      } finally {
        reader.held.delete("core");
      }
    });
    if (problems.length) return c.fail(problems.join(", "));
    return c.pass(`${c.login} wrote on the PR after the App refusal. ${bot} labelled the issue and edited ${c.login}'s comment through REST and GraphQL.`);
  } finally {
    at.remove();
  }
}

const marked = async (c, n) => (await c.issueComments(n)).filter((x) => x.body.startsWith(`<!-- pendulum:${n}:`));
const botWrote = (c, x) => x.user.login === c.appLogin && isPendulumApp(x, APP_ID);

function recordIds(n, comments) {
  return ["plan", "exits"].map((kind) => {
    const found = comments.filter((x) => x.body.startsWith(marker(n, kind)));
    if (found.length !== 1) throw new Error(`#${n} has ${found.length} ${kind} comments`);
    return found[0].id;
  });
}

async function checkAuthors(c, n, before, mixed) {
  const after = await marked(c, n);
  if (!isDeepStrictEqual(recordIds(n, before), recordIds(n, after))) throw new Error(`#${n} replaced its plan or exits`);
  const old = new Set(mixed ? before.map((x) => x.id) : []);
  const fresh = after.filter((x) => !old.has(x.id));
  if (!fresh.length || !fresh.every((x) => botWrote(c, x))) throw new Error(`#${n} missing records by ${c.appLogin} through App ${APP_ID}`);
  const pr = await c.prOf(n);
  if (!pr || !(await c.pull(pr.number)).merged) throw new Error(`#${n} did not merge`);
  const read = (kind) => ghApi(`repos/${c.repo}/pulls/${pr.number}/${kind}?per_page=100`, { paginate: true });
  const [comments, reviews, replies] = await Promise.all([c.issueComments(pr.number), read("reviews"), read("comments")]);
  if (!comments.length || !reviews.length || ![...comments, ...reviews, ...replies].every((x) => x.user.login === c.login)) throw new Error(`PR #${pr.number} expected comments and reviews by ${c.login}`);
  return { issue: n, pr: pr.number, records: recordIds(n, after), appComments: fresh.length, comments: comments.length, reviews: reviews.length, replies: replies.length };
}

// Stop just before work would chain the review, so another local run can take it up.
async function workOnly(c, loop, n, mixed) {
  const correct = (x) => mixed ? x.user.login === c.login : botWrote(c, x);
  const result = await c.write(`work on #${n}`, () => loop.withLease(n, "work", async () => {
    const lease = (await marked(c, n)).find((x) => x.body.startsWith(marker(n, "lease")));
    if (!lease || !correct(lease)) throw new Error(`#${n} missing its expected lease`);
    return loop.stage(n, "work", "worker.mjs", ["--issue", String(n)]);
  }));
  if (result.exit !== "delivered") throw new Error(`#${n} work ended ${result.exit}`);
  const records = await marked(c, n);
  recordIds(n, records);
  if (!records.every(correct)) throw new Error(`#${n} wrong work author`);
  return records;
}

export async function runLocalAppRecords(c, [first, second]) {
  if (Number(localApp().app?.id) !== APP_ID) return c.fail(`use the bench App ${APP_ID}`);
  await c.api(`repos/${c.repo}/actions/workflows/pendulum.yml/disable`, { method: "PUT" });
  const dir = mkdtempSync(join(tmpdir(), "pendulum-local-records-"));
  const checkout = join(dir, "clone");
  const id = process.env.PENDULUM_LOCAL_APP_ID;
  const key = process.env.PENDULUM_LOCAL_APP_KEY;
  let at;
  try {
    at = await pluginAt(join(import.meta.dirname, "../.."), c.pin);
    const load = (path) => import(pathToFileURL(join(at.plugin, "scripts", path)));
    const [{ Local }, { exitsOf }, { logTo }, { primeSelf }, { usageDirs }] = await Promise.all(["local.mjs", "lib/reconcile.mjs", "lib/inputs.mjs", "lib/github.mjs", "stage-host.mjs"].map(load));
    logTo(process.stderr);
    await c.gh("repo", "clone", c.repo, checkout, "--", "-q");
    const start = async () => {
      const loop = await new Local({ repo: c.repo, checkout }).init();
      loop.solo = "run";
      await primeSelf(loop.opts);
      return loop;
    };
    delete process.env.PENDULUM_LOCAL_APP_ID;
    delete process.env.PENDULUM_LOCAL_APP_KEY;
    const login = await start();
    const a = (await c.file(first)).number;
    const old = await workOnly(c, login, a, true);
    Object.assign(process.env, { PENDULUM_LOCAL_APP_ID: id, PENDULUM_LOCAL_APP_KEY: key });
    const loop = await start();
    const b = (await c.file(second)).number;
    const records = await workOnly(c, loop, b, false);
    const dirs = usageDirs(loop.ws(b));
    try {
      await c.deleteVariable("PENDULUM_APP_ID");
      await loop.readVariables();
      if (!exitsOf(records, b).unread) return c.fail(`#${b} trusted unverified exits`);
      const refused = await loop.runIssue(b).then(() => false, (e) => e.unread);
      if (!refused || !isDeepStrictEqual(usageDirs(loop.ws(b)), dirs)) return c.fail(`#${b} did not hold before review`);
    } finally {
      await c.setVariable("PENDULUM_APP_ID", String(APP_ID));
      await loop.readVariables();
    }
    await c.write(`finish #${b}`, () => loop.runToEnd(b, { wait: true }));
    c.evidence.app = await checkAuthors(c, b, records, false);
    await c.write(`finish #${a}`, () => loop.runToEnd(a, { wait: true }));
    c.evidence.mixed = await checkAuthors(c, a, old, true);
    return c.pass(`${c.appLogin} wrote issue records and ${c.login} wrote on PRs. Both merged with their original plan and exits. No start without the variable.`);
  } finally {
    Object.assign(process.env, { PENDULUM_LOCAL_APP_ID: id, PENDULUM_LOCAL_APP_KEY: key });
    at?.remove();
    rmSync(dir, { recursive: true, force: true });
  }
}
