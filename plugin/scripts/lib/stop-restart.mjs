// `pendulum start <issue>`, `pendulum stop <issue>` and `pendulum restart <issue>`: a person's start (`pendulum:draft`
// taken off a draft no stage has run on, or whose restart waits for that), stop (`pendulum:draft` applied, its labels, branch
// and PR kept) or restart (`pendulum:restart` applied, which the dispatcher acts on once no stage runs: stop.mjs
// restartSteps) of one Objective, written as the label every pass already reads. Shaped as `pendulum resume`
// (resume.mjs): the caller, Pendulum's App id and the facts are read first, and the command is refused with nothing
// written when the issue is closed or no Objective, a restart is pending, or the caller cannot push. A PR in the merge
// queue is no refusal: either label takes it out (stop.mjs stopSteps, restartSteps), and the output says so. A restart
// names what it discards (its open PR, the `pendulum/<issue>` branch at its head, the plan comment) before it writes. After the write the facts are read again, and the stop or restart counts once they show the label.
// A start also asks first what every stage asks before it reads the text: whether the issue's author, last editor and
// latest title renamer can each push (objective-trust.mjs objectiveTrusted), and names the open issues it then waits on.
import { DRAFT_LABEL, resumeCommand } from "./activation.mjs";
import { primePendulumApp } from "./app-id.mjs";
import { addLabels, blockedByRelations, ensureLabel, getIssue, inMergeQueue, ownHeadPrs, removeLabel, rest } from "./github.mjs";
import { planHomeIn } from "./ledger.mjs";
import { pendulumAppId, selfLogin, setPendulumApp, setSelf } from "./logic.mjs";
import { readFacts, reconcile, stateSettings } from "./reconcile.mjs";
import { authorFix, objectiveTrusted } from "./objective-trust.mjs";
import { READ_BACK, serveNext, shownSteps, tokenNext, unreadBlockersText, unreadRefusal, unwaitSteps, waitsText } from "./resume.mjs";
import { RESTART_LABEL, RESTART_LABEL_SPEC, labelTrust, restoreCommand } from "./stop.mjs";
import { drive } from "./steps.mjs";
import { settleLabels } from "./objective-labels.mjs";

/** Each command's JSON schema: its name and major version. */
export const HALT_SCHEMA = Object.freeze({ start: "pendulum-start/1", stop: "pendulum-stop/1", restart: "pendulum-restart/1" });
/** The exit codes, as `pendulum resume`'s: done (or done already); refused, nothing written; written, but not shown. */
export const HALT_EXIT = Object.freeze({ started: 0, stopped: 0, restarted: 0, already: 0, checked: 0, refused: 1, unconfirmed: 2, failed: 2 });
/** The label each command applies, or for a start takes off. */
const LABEL = { start: DRAFT_LABEL, stop: DRAFT_LABEL, restart: RESTART_LABEL };
/** Each command's outcome once done. */
const DONE = { start: "started", stop: "stopped", restart: "restarted" };

export const haltCommand = (kind, n, repo = null) => `pendulum ${kind} ${n}${repo ? ` --repo ${repo}` : ""}`;

/** The newest exit record as the output names it: its kind, stage and time. */
const exitOf = (x) => (x ? { kind: x.kind, stage: x.stage ?? null, at: x.at ?? null } : null);
/** The Objective's state as reconcile draws it (`Draft` while Draft is on), what it does next and why. */
const stateOf = (f) => {
  const d = reconcile(f);
  return { state: f.issue.draft ? "Draft" : d.state, action: d.action, why: d.why };
};

/**
 * Whether Objective `facts` (reconcile.mjs readFacts) may be started (`kind` "start"), stopped ("stop") or restarted
 * ("restart") from its facts alone: `{refuse: {code, reason}}`, `{already: true}` (a stop with Draft on already, a start
 * with it off), or `{}` to go on. A start is for a draft no stage has run on: a draft that ran goes on with a resume, unless
 * its restart waits for Draft's removal, which plans it anew. Always
 * `from`: its state now and its newest exit record; `stage`: the live lease's holder and action, which the label ends
 * within two minutes, null when no stage runs.
 */
export function haltVerdict(kind, facts) {
  const { issue, lease, exits } = facts;
  const from = { ...stateOf(facts), exit: exitOf(exits.at(-1)) };
  const stage = lease?.live ? { holder: lease.holder, action: lease.action, expires: new Date(lease.expires).toISOString() } : null;
  const refuse = (code, reason) => ({ from, stage, refuse: { code, reason } });
  if (!issue.open) return refuse("closed", "the issue is closed");
  if (!issue.objective) return refuse("not-objective", "it is no Objective: its Objective label is off");
  if (kind === "start") {
    if (!issue.draft) return { from, stage, already: true };
    if (!issue.restart && (exits.length || reconcile({ ...facts, issue: { ...issue, draft: false } }).lost)) return refuse("ran", "a stage has run on it already, so it goes on with a resume, from its branch and PR");
    if (lease?.unread) return refuse("unread", lease.why ?? "whether a stage still holds it could not be read for now");
    if (stage) return refuse("lease", `${stage.holder} holds it for ${stage.action} until ${stage.expires}; a stage still ends`);
    return { from, stage };
  }
  if (issue.restart) return refuse("restart", `a restart is pending (\`${RESTART_LABEL}\`): the dispatcher restarts it from the issue's text`);
  if (kind === "stop" && issue.draft) return { from, stage, already: true };
  return { from, stage };
}

/**
 * What a restart of Objective `n` of `repo` discards, from its `facts`, its open PR's place in the merge queue
 * (`queued`: true, false, or null when unread) and its branch's `head` (null when there is none): its open PR
 * (`{number, queued}`, taken out of the merge queue and closed with its review), the `pendulum/<n>` branch (`{name, head,
 * restore}`, deleted; `restore`: stop.mjs restoreCommand), and its plan comment (`{id, url}`, set aside; ledger.mjs
 * planHomeIn). Each null when there is none.
 */
export function restartDiscards(repo, n, facts, { queued = null, head = null, url = null } = {}) {
  const pr = facts.pr?.state === "open" ? { number: facts.pr.number, queued } : null;
  const plan = planHomeIn(facts.read?.comments || [], n);
  return { pr, branch: head ? { name: `pendulum/${n}`, head, restore: restoreCommand(repo, n, head) } : null, plan: plan ? { id: plan.id, url: plan.html_url ?? (url ? `${url}#issuecomment-${plan.id}` : null) } : null };
}

/** A PR's place in the merge queue (true, false, null unread) as the output says what the label does to it. */
const queuedText = (q) => (q === true ? "taken out of the merge queue and " : q === null ? "taken out of the merge queue if it is there, and " : "");

/** restartDiscards as the line a person reads before the write. */
export function discardsText(n, d) {
  const list = [d.pr ? `PR #${d.pr.number}, ${queuedText(d.pr.queued)}closed with its review` : "", d.branch ? `branch \`${d.branch.name}\` at ${d.branch.head}, deleted (\`${d.branch.restore}\` keeps its commits)` : "", d.plan ? `the plan comment${d.plan.url ? ` ${d.plan.url}` : ""}, set aside` : ""].filter(Boolean);
  return `#${n} restart discards: ${list.length ? list.join("; ") : "no PR, branch or plan comment"}. The restarted run plans from the issue's current text on the default branch.\n`;
}

/**
 * The commands that follow a result `r`, each with why: after a stop, the resume that is its way back; after a restart,
 * `pendulum wait` (and with Draft on, its removal first, which the restart waits for; and for a local Objective what
 * resume.mjs serveNext says of the serve that takes it up); the same command again where a read or
 * a write may change on a second try; and for a refusal, what moves it.
 */
export function haltNext(r, { serve = undefined, checkout = null } = {}) {
  const repo = r.repo;
  const wait = (why) => ({ why, command: `pendulum wait ${r.issue} --repo ${repo}` });
  // A start's write names the text it was checked on, so it refuses one changed since.
  const run = `${haltCommand(r.kind, r.issue, repo)}${r.kind === "start" && r.sha ? ` --sha ${r.sha}` : ""}`;
  const again = (why) => ({ why, command: run });
  const saveApp = { why: "an admin saves it once, for every local command on this repository", command: `gh variable set PENDULUM_APP_ID --body <ID> --repo ${repo}` };
  if (r.outcome === "stopped" || (r.kind === "stop" && r.outcome === "already")) return [{ why: `the way back, on the user's yes once its stage has ended: it goes on from its branch and PR`, command: resumeCommand(r.issue, repo) }];
  if (r.kind === "start") {
    if (r.outcome === "checked") return [
        ...(r.runsUnread ? [{ why: "rules out an earlier run first, with Pendulum's App id (its App settings page shows it)", command: `${haltCommand("start", r.issue, repo)} --check --app <ID>` }] : []),
        { why: "only on the user's yes: starts it, which spends", command: run },
      ];
    if (r.outcome === "started" || r.outcome === "already") return [wait("one JSON line when it Blocks, asks a Question, goes In review, merges or closes"), ...serveNext(r, { serve, checkout, state: r.to?.state, lease: r.stage && { live: true } }), ...(r.runsUnread ? [saveApp] : [])];
  }
  if (r.outcome === "checked") return [{ why: "only on the user's yes: applies the restart, which discards what is listed", command: haltCommand(r.kind, r.issue, repo) }];
  if (r.outcome === "restarted") {
    const held = r.to?.state === "Draft" ? [{ why: "Draft holds it, and the restart waits for Draft's removal: remove it on the user's yes", command: haltCommand("start", r.issue, repo) }] : [];
    const local = serveNext(r, { serve, checkout });
    return [...held, wait("one JSON line when it Blocks, asks a Question, goes In review, merges or closes"), ...local];
  }
  if (r.outcome === "unconfirmed" || r.outcome === "failed") return [again("reads the facts again and writes only what is still missing")];
  switch (r.refused?.code) {
    case "unread":
      return [again("the read may answer on a second try")];
    case "token":
      return tokenNext(r.refused, repo, "run it again");
    case "ran":
      return [{ why: "only on the user's yes: it goes on from its branch and PR", command: resumeCommand(r.issue, repo) }, ...(r.app === null && r.route !== "local" ? [saveApp] : [])];
    case "changed":
      return [{ why: "shows the text's people as it is now; start it on a yes to that text", command: `${haltCommand("start", r.issue, repo)} --check` }];
    case "lease":
      return [again("once that stage has ended, normally within two minutes")];
    case "restart":
      return [wait("it goes on by itself; this tells when it stops again")];
    case "app":
      return [
        { why: "with Pendulum's App id (its App settings page shows it), so the App's records count as Pendulum's", command: `${haltCommand(r.kind, r.issue, repo)} --app <ID>` },
        saveApp,
      ];
    default:
      return [];
  }
}

/** What follows once the facts show the command's label: a stop sets its Objective's own labels. Returns its state now; a start said its own before the write. */
function* writtenSteps(kind, facts) {
  if (kind === "start") return {};
  if (kind === "stop") yield { settle: facts };
  return { to: stateOf(facts) };
}

/**
 * The reads and writes of `pendulum start` (`kind` "start"), `pendulum stop` ("stop") or `pendulum restart` ("restart") as steps (steps.mjs,
 * answered by haltIO), resume.mjs resumeSteps' own: `{read: "user"}`, `{read: "app"}`, `{read: "facts"}`, `{read:
 * "permission", actor}`, `{read: "queue", pr}` (its open PR's place in the merge queue, unknown when the read fails); for a restart `{read: "head"}` (the branch's head sha, null when it has
 * none) and `{show: discards}` (restartDiscards, said before any write; with `check`, the last step) then `{write: "label"}` (the restart label made
 * when the repository lacks it); `{write: "apply"}` (the command's label: put on, or for a start taken off), `{pause: ms}` before a read back; and for a stop, once
 * Draft shows, `{settle: facts}` (objective-labels.mjs settleLabels: its PR and labels as the dispatcher would leave them). A start
 * reads `{read: "trust"}` (objective-trust.mjs objectiveTrusted) and, for the state it then shows, `{read: "blockers"}`
 * (resume.mjs shownSteps), before its write; with no App id known off the local route, first `{read: "head"}` and
 * `{read: "pulls"}` (every PR from its branch), either of which shows a stage ran. `sha`: the text the user said yes to
 * (objective-trust.mjs objectiveSha, a check's own `sha`); a start on another text is refused (`changed`). `waiting`: the
 * label a stop puts on beside Draft (issue-meta.mjs waitingLabel), also on one that is a draft already; a start takes
 * every such label off (resume.mjs unwaitSteps). A read
 * that fails before any write refuses (`unread`). Returns `{schema, kind, repo, issue, url, checkout, app, outcome,
 * exit, refused, from, stage, pr, discards, people, sha, blockers, blockersUnread, runsUnread, writes, to, route, error, next}`: `pr`, its open PR (`{number, queued}`:
 * whether it is in the merge queue, which the label takes it out of; null unread), else null; `people`, who vouches for a started issue's text (`{role, login}`), `sha` that text's, `blockers` the open issues it
 * waits on and `blockersUnread` why they could not be read (shownSteps); `runsUnread`, why an earlier run could not be
 * ruled out (no App id), else null; `outcome` started, stopped, restarted, already (a stop
 * with Draft on, a start with it off: that label not written again), checked (`check`: what a restart discards or a start's readiness, nothing written), refused, unconfirmed (written, the label not read back) or failed (a write failed);
 * `stage`, the stage the label ends (haltVerdict); `to`, its state after the write.
 */
export function* haltSteps(kind, n, { repo, checkout = null, serve = undefined, check = false, sha = null, waiting = null, readBack = READ_BACK, tokenFrom = null }) {
  const out = { schema: HALT_SCHEMA[kind], kind, repo, issue: n, url: null, checkout, app: null, outcome: null, exit: null, refused: null, from: null, stage: null, pr: null, discards: null, people: null, sha: null, blockers: null, blockersUnread: null, runsUnread: null, writes: [], to: null, route: null, error: null, next: [] };
  const done = (outcome, more = {}) => {
    const r = { ...out, ...more, outcome, exit: HALT_EXIT[outcome] };
    return { ...r, next: haltNext(r, { serve, checkout }) };
  };
  const unread = (what, e) => done("refused", { refused: unreadRefusal(what, e, tokenFrom), error: String(e?.message || e).slice(0, 200) });
  let user, read, may;
  let queued = null;
  try {
    user = yield { read: "user" };
  } catch (e) {
    return unread("the caller's login", e);
  }
  try {
    out.app = (yield { read: "app" }) ?? null;
  } catch (e) {
    return unread("Pendulum's App id", e);
  }
  try {
    read = yield { read: "facts" };
  } catch (e) {
    return unread("the Objective's issue, records and PR", e);
  }
  const { facts, url, counted = null } = read;
  Object.assign(out, { url, route: facts.issue.local ? "local" : "actions" });
  const v = haltVerdict(kind, facts);
  Object.assign(out, { from: v.from, stage: v.stage });
  // Off the local route Pendulum's records (its lease, exit records and plan comment) are its App's: with no App id they
  // read as none. Closed, no Objective and a restart pending need no record. A start, a repository's first
  // command, goes on where nothing else shows a stage ran (below), and says it could not rule one out.
  const recordsUnread = out.app === null && !facts.issue.local;
  if (kind !== "start" && recordsUnread && !v.refuse) return done("refused", { refused: { code: "app", reason: "Pendulum's App id is unknown here (no --app, no PENDULUM_LOCAL_APP_ID, no local copy, and the PENDULUM_APP_ID variable not read), so its lease, exit records and plan comment cannot be told from anyone else's" } });
  if (v.refuse) return done("refused", { refused: v.refuse });
  try {
    may = yield { read: "permission", actor: user };
  } catch (e) {
    return unread(`whether ${user?.login} can push to ${repo}`, e);
  }
  // Draft is honoured from anyone (stop.mjs stopCause); its removal and a restart label only from one who can push (labelTrust).
  const cannot = `${user?.login} cannot push to ${repo} and is no maintainer the workflow names${kind === "stop" ? "" : `, so Pendulum would not count the ${kind}`}`;
  if (may !== true) return done("refused", { refused: { code: "push", reason: may === "unread" ? `whether ${user?.login} can push to ${repo} could not be read for now` : cannot } });
  // An open PR in the merge queue is taken out by either label (stop.mjs stopSteps, restartSteps): said, never refused.
  if (facts.pr?.state === "open") {
    try {
      queued = !!(yield { read: "queue", pr: facts.pr.number });
    } catch {
      queued = null;
    }
    out.pr = { number: facts.pr.number, queued };
  }
  if (kind === "start" && recordsUnread) out.runsUnread = "Pendulum's App id is unknown here, so its records of an earlier run, if there was one, could not be read";
  if (v.already && waiting && !facts.labels.includes(waiting)) {
    try {
      yield { write: "apply", labels: [waiting] };
    } catch (e) {
      return done("failed", { error: `applying \`${waiting}\` failed: ${String(e?.message || e).slice(0, 200)}` });
    }
    out.writes.push({ op: "add", label: waiting });
  }
  if (v.already) return done("already", kind === "start" ? yield* shownSteps(facts, counted, repo) : yield* writtenSteps(kind, facts));
  if (kind === "start") {
    if (recordsUnread && !facts.issue.restart) {
      let ran;
      try {
        const head = yield { read: "head" };
        const pr = facts.pr ?? (yield { read: "pulls" })[0];
        ran = pr ? `PR #${pr.number} from \`pendulum/${n}\`` : head ? `the branch \`pendulum/${n}\`` : null;
      } catch (e) {
        return unread(`the branch \`pendulum/${n}\` and its PRs`, e);
      }
      if (ran) return done("refused", { refused: { code: "ran", reason: `${ran} shows a stage has run on it, so it goes on with a resume` } });
    }
    // What it shows once Draft is off, said before the write.
    Object.assign(out, yield* shownSteps({ ...facts, issue: { ...facts.issue, draft: false } }, counted, repo));
    // The text last, so the least time passes between this read and the write.
    let t;
    try {
      t = yield { read: "trust" };
    } catch (e) {
      return unread("who wrote the issue", e);
    }
    if (!t.ok) return done("refused", { refused: { code: "trust", reason: t.reason, fix: authorFix("start it")[t.role] ?? null } });
    if (sha !== null && sha !== t.sha) return done("refused", { refused: { code: "changed", reason: "the issue's title, body or harness, model and host labels changed since the check that was agreed to" } });
    Object.assign(out, { people: t.people.map(([role, login]) => ({ role, login })), sha: t.sha });
    if (check) return done("checked");
  }
  if (kind === "restart") {
    let head;
    try {
      head = yield { read: "head" };
    } catch (e) {
      return unread(`the head of \`pendulum/${n}\``, e);
    }
    out.discards = restartDiscards(repo, n, facts, { queued, head, url });
    yield { show: out.discards };
    if (check) return done("checked", { to: stateOf(facts) });
  }
  const label = LABEL[kind];
  const labels = [label, ...(waiting ? [waiting] : [])];
  for (const op of kind === "restart" ? ["label", "apply"] : ["apply"]) {
    try {
      yield op === "apply" ? { write: op, labels } : { write: op };
    } catch (e) {
      return done("failed", { error: `${op === "label" ? "making" : kind === "start" ? "removing" : "applying"} \`${label}\` failed: ${String(e?.message || e).slice(0, 200)}` });
    }
    if (op === "apply") out.writes.push(...labels.map((l) => ({ op: kind === "start" ? "remove" : "add", label: l })));
  }
  if (kind === "start") yield* unwaitSteps(facts.labels);
  const shows = (f) => !!f && (kind === "start" ? !f.issue.draft : kind === "stop" ? f.issue.draft : f.issue.restart);
  let after = null;
  for (let k = 0; k < readBack.tries && !shows(after); k += 1) {
    try {
      if (k) yield { pause: readBack.pauseMs * 2 ** (k - 1) };
      after = (yield { read: "facts" }).facts;
    } catch (e) {
      return done("unconfirmed", { to: after ? stateOf(after) : null, error: `the read back failed: ${String(e?.message || e).slice(0, 200)}` });
    }
  }
  if (shows(after)) return done(DONE[kind], yield* writtenSteps(kind, after));
  return done("unconfirmed", { to: after ? stateOf(after) : null });
}

/**
 * The GitHub call of each step of haltSteps on Objective `n` of `repo`, as the caller's token (`opts`), as resume.mjs
 * resumeIO makes them (the caller's login set as Pendulum's own, Pendulum's App from `appId` or primePendulumApp);
 * `show` goes to `show(discards)`; `over`: objective-labels.mjs settleLabels'.
 */
export function haltIO(kind, repo, n, opts, { label, maxParts, settings = {}, appId = null, appRead = {}, over = null, show = () => {} }) {
  const branch = encodeURIComponent(`pendulum/${n}`).replace(/%2F/g, "/");
  return async (s) => {
    if (s.read === "user") {
      const u = await rest("user", opts);
      if (u?.login) setSelf(u.login);
      return u;
    }
    if (s.read === "app") {
      if (pendulumAppId() !== null) return pendulumAppId();
      if (appId === null) return primePendulumApp(repo, { token: opts.token, read: appRead });
      setPendulumApp(appId);
      return appId;
    }
    if (s.read === "facts") {
      const issue = await getIssue(repo, n, opts);
      return { url: issue?.html_url ?? null, counted: issue?.issue_dependencies_summary ?? null, facts: await readFacts(repo, n, opts, { issue, label, maxParts, ...stateSettings(settings) }) };
    }
    if (s.read === "permission") return labelTrust(repo, opts, { refusals: true })(s.actor);
    if (s.read === "queue") return inMergeQueue(repo, s.pr, opts);
    if (s.read === "pulls") return ownHeadPrs(await rest(`repos/${repo.full}/pulls?state=all&head=${encodeURIComponent(`${repo.owner}:pendulum/${n}`)}&per_page=10`, opts));
    if (s.read === "trust") return objectiveTrusted(repo, n, opts, { what: "Pendulum would Block before it reads the text" });
    if (s.read === "blockers") return blockedByRelations(repo, n, opts);
    if (s.read === "head") {
      try {
        return (await rest(`repos/${repo.full}/git/ref/heads/${branch}`, opts))?.object?.sha ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    }
    if ("show" in s) return show(s.show);
    if (s.settle) return settleLabels(repo, { number: n, labels: s.settle.labels }, s.settle, opts, { over });
    if (s.write === "label") return ensureLabel(repo, RESTART_LABEL, RESTART_LABEL_SPEC.color, RESTART_LABEL_SPEC.description, opts);
    if (s.write === "apply") return kind === "start" ? removeLabel(repo, n, LABEL[kind], opts) : addLabels(repo, n, s.labels, opts);
    if (s.write === "unwait") return removeLabel(repo, n, s.label, opts);
    if (s.pause) return new Promise((r) => setTimeout(r, s.pause));
    throw new Error(`${kind}: no such step ${JSON.stringify(s)}`);
  };
}

/**
 * Start, stop or restart Objective `n` of `repo` (github.mjs repoOf) as the person whose token `opts` carries: haltSteps made
 * on GitHub (haltIO; `io`, a test's own steps). Its caller's own login (logic.mjs setSelf) is saved before and restored
 * after, as resume.mjs resumeObjective does. Returns haltSteps' result.
 */
export async function haltObjective(kind, repo, n, opts, { label, maxParts, settings = {}, appId = null, appRead = {}, over = null, checkout = null, serve = undefined, check = false, sha = null, waiting = null, show = () => {}, readBack = READ_BACK, tokenFrom = null, io = null } = {}) {
  const self = selfLogin();
  try {
    return await drive(haltSteps(kind, n, { repo: repo.full, checkout, serve, check, sha, waiting, readBack, tokenFrom }), io ?? haltIO(kind, repo, n, opts, { label, maxParts, settings, appId, appRead, over, show }));
  } finally {
    setSelf(self);
  }
}

/** A state as the line says it: `Blocked (review)`, or with its action and why after the write. */
const stateText = (s) => (s ? `${s.state}${s.exit?.stage ? ` (${s.exit.stage})` : ""}` : "unknown");

/** haltObjective's result as the lines a person reads: what happened, from what to what, and the next command. */
export function haltText(r) {
  const next = r.next.map((x) => `${x.command} (${x.why})`).join("; ");
  const then = next ? ` Next: ${next}` : "";
  const stage = !r.stage ? "" : r.outcome === "checked" ? ` A restart would stop its running ${r.stage.action} stage (${r.stage.holder}) first, normally within two minutes.` : ` Its ${r.stage.action} stage (${r.stage.holder}) reads the label within a minute and ends, normally within two.`;
  const pr = r.pr ? ` PR #${r.pr.number} becomes a draft${r.pr.queued === true ? ", taken out of the merge queue" : r.pr.queued === null ? ", taken out of the merge queue if it is there" : ""}.` : "";
  const label = LABEL[r.kind];
  const to = r.to ? `${r.to.state}, ${r.to.action} (${r.to.why})` : "unknown";
  const by = r.people ? ` Its text is vouched for by ${r.people.map((p) => `${p.role} ${p.login}`).join(", ")}.` : "";
  const shows = r.to?.state === "Waiting" && r.blockers ? waitsText(r.blockers) : to;
  if (r.kind === "start") {
    const unsure = `${unreadBlockersText(r)}${r.runsUnread ? ` Not ruled out: ${r.runsUnread}; give it with \`--app <ID>\`.` : ""}`;
    if (r.outcome === "started") return `#${r.issue} started (\`${label}\` off): ${shows}.${by}${unsure}${then}\n`;
    if (r.outcome === "checked") return `#${r.issue} can start (--check): nothing written. Once started it is ${shows}.${by}${unsure}${then}\n`;
    if (r.outcome === "already") return `#${r.issue} is started already (\`${label}\` off): ${shows}; nothing written.${unsure}${then}\n`;
    if (r.outcome === "refused") return `#${r.issue} not started, nothing written: ${r.refused.reason} (${r.refused.code}).${r.refused.fix ? ` ${r.refused.fix}` : ""}${then}\n`;
    if (r.outcome === "unconfirmed") return `#${r.issue}: removed \`${label}\`, but ${r.error ? `${r.error}, so it is not shown yet` : "its facts do not show it yet"}.${then}\n`;
  }
  switch (r.outcome) {
    case "stopped":
      return `#${r.issue} stopped (\`${label}\` on): ${stateText(r.from)} → ${to}; its labels, branch and PR are kept.${pr}${stage}${then}\n`;
    case "restarted":
      return `#${r.issue} restart asked (\`${label}\` on): ${stateText(r.from)} → ${to}. Once no stage runs, the dispatcher discards what is listed above and queues it from the issue's current text.${stage}${then}\n`;
    case "checked":
      return `#${r.issue} not restarted (--check): nothing written.${stage}${then}\n`;
    case "already":
      return `#${r.issue} is stopped already (\`${label}\` on): ${to}; ${r.writes.length ? `\`${r.writes[0].label}\` added` : "only its state and status labels were set, where they differed"}.${then}\n`;
    case "refused":
      return `#${r.issue} not ${r.kind === "stop" ? "stopped" : "restarted"}, nothing written: ${r.refused.reason} (${r.refused.code}).${then}\n`;
    case "unconfirmed":
      return `#${r.issue}: applied \`${label}\`, but ${r.error ? `${r.error}, so it is not shown yet` : `its facts do not show it yet (${to})`}.${then}\n`;
    default:
      return `#${r.issue}: ${r.error}.${then}\n`;
  }
}
