// Exercise the pinned local writer on a bench repository, without starting a stage.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

async function crossComment(c, n, create, change, author, appId) {
  const list = `repos/${c.repo}/issues/${n}/comments`;
  const made = await create(list, "POST", { body: `Comment by ${author}` });
  const path = `repos/${c.repo}/issues/comments/${made.id}`;
  const body = `Edited by the other writer on #${n}`;
  await change(path, "PATCH", { body });
  const read = await c.api(path);
  const by = (x) => x.user.login === author && (x.performed_via_github_app?.id ?? null) === appId;
  if (!by(made) || !by(read) || read.body !== body) throw new Error(`comment ${made.id} on #${n} lost its author, App attribution or edit`);
  await change(path, "DELETE");
  if ((await c.issueComments(n)).some((x) => x.id === made.id)) throw new Error(`comment ${made.id} still on #${n}`);
}

async function display(c, n, change, bot, problems) {
  const path = `repos/${c.repo}/issues/${n}`;
  const added = await change(`${path}/labels`, "POST", { labels: [ACTIVE_LABEL] });
  if (!added.some((l) => l.name === ACTIVE_LABEL)) throw new Error(`label missing on #${n}`);
  await change(`${path}/labels/${encodeURIComponent(ACTIVE_LABEL)}`, "DELETE");
  const events = (await c.prEvents(n)).filter((e) => e.label?.name === ACTIVE_LABEL);
  for (const event of ["labeled", "unlabeled"]) {
    const actor = events.findLast((e) => e.event === event)?.actor?.login;
    if (actor !== bot) problems.push(`#${n} ${event} by ${actor}, expected ${bot}`);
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
    const { number } = await c.api(`repos/${c.repo}/issues`, { method: "POST", body: { title } });
    c.opened.issues.add(number);
    const pr = await c.directPr({ branch: `scenario/writers-${c.stamp}`, path: "notes/writers.md", edit: () => title, title, body: `Refs #${number}` });
    Object.assign(c.evidence, { issue: number, pr: pr.number, usd: 0 });
    const problems = [];
    const login = (path, method, body) => c.api(path, { method, body });
    const write = (key, who) => async (path, method, body) => {
      gh.takeCalls();
      const answer = await c.write(path, () => gh.rest(path, { method, body, token: key }));
      const { writes } = gh.takeCalls();
      if (!writes.has(who) || writes.size !== 1) problems.push(`${method} ${path} expected ${who}, got ${[...writes.keys()].join(", ")}`);
      return answer;
    };
    const change = write(token, "app");
    await crossComment(c, number, write(token, "login"), change, c.login, null);
    await crossComment(c, number, write(minted.token, "app"), login, bot, Number(app.id));
    await display(c, number, change, bot, problems);
    await crossComment(c, pr.number, write(token, "login"), change, c.login, null);
    await display(c, pr.number, change, bot, problems);
    if (problems.length) return c.fail(problems.join(", "));
    return c.pass(`${c.login} and ${bot} edited and deleted each other's comments, ${bot} labelled and unlabelled the issue and PR`);
  } finally {
    at.remove();
  }
}
