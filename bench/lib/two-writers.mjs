// Exercise the pinned local writer on a bench repository, without starting a stage.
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
