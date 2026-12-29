// `pendulum resume <issue>`: a person's go on a stopped Objective (Blocked, a Question, In review, waiting or paused, or
// made a draft), written as the one go every pass already reads (stop.mjs requeuedIn, reconcile.mjs readFacts): a
// trusted Draft removal after the Objective's newest exit record. Draft is applied first when it is absent, then
// removed; after a person's stop (Draft on) it is only removed. Before any write the facts are read and the resume is
// refused, with nothing written, when reconcile's own rules say a go would not count or would not be this command's to
// give (a live lease, a lost stage with Draft off, a restart pending, a Block no resume gets past, a PR in the merge
// queue, a caller who cannot push). With Draft on, a lost stage's go is Draft's removal alone, after which the
// lost-stage rule takes it (no pass applies that rule while Draft is on). After the writes the facts are read again,
// and the go counts only when they show it. Decided on structure only: labels, exit records, the lease, timeline events
// and the Blocked notice's record.
import { DRAFT_LABEL, resumeCommand } from "./activation.mjs";
import { noServeOf } from "./attention.mjs";
import { waitingLabels } from "./issue-meta.mjs";
import { pendulumNotice } from "./answer-check.mjs";
import { primePendulumApp } from "./app-id.mjs";
import { clockText } from "./clock.mjs";
import { addLabels, blockedByRelations, getIssue, inMergeQueue, permissionRefused, removeLabel, rest } from "./github.mjs";
import { BLOCK_NEXT, noBlockersCounted, openBlockersOf, pendulumAppId, selfLogin, setPendulumApp, setSelf } from "./logic.mjs";
import { GO_AFTER, exitedUnder, readFacts, reconcile, shownState, stateSettings } from "./reconcile.mjs";
import { blockedReasonOf } from "./status.mjs";
import { RESTART_LABEL, labelTrust } from "./stop.mjs";
import { drive } from "./steps.mjs";

/**
 * Why a draft waited, off once Draft is: `{write: "unwait", label}` for each waiting label among `labels`. One GitHub
 * refuses costs nothing: the dispatcher's tick takes it off a started Objective.
 */
export function* unwaitSteps(labels) {
  for (const label of waitingLabels(labels)) {
    try {
      yield { write: "unwait", label };
    } catch {
      // the tick's
    }
  }
}

/** The JSON schema of `pendulum resume --json`: its name and major version. */
export const RESUME_SCHEMA = "pendulum-resume/1";
/** The exit codes: the go counted (or counted already); refused, nothing written; written, but the go not shown. */
export const RESUME_EXIT = Object.freeze({ resumed: 0, already: 0, refused: 1, unconfirmed: 2, failed: 2 });
/**
 * How many times the facts are read back after the writes, and the first pause between two reads (doubled after each):
 * GitHub lists a label event on the timeline a moment after the write lands (stop.mjs DRAFT_REMOVAL_UNREAD), and until
 * then the go reads as unread.
 */
export const READ_BACK = Object.freeze({ tries: 4, pauseMs: 1000 });

/** The newest exit record as the output names it: its kind, stage and time, a Block's cause, way on and reason. */
const exitOf = (x) => (x ? { kind: x.kind, stage: x.stage ?? null, at: x.at ?? null, ...(x.cause ? { cause: x.cause } : {}), ...(x.next ? { next: x.next } : {}), ...(x.reason ? { reason: x.reason } : {}) } : null);

/**
 * The way on past the newest exit record `last` when it is a Block (logic.mjs BLOCK_NEXT), else null: the record's own
 * `next`, else the newest Blocked notice of Pendulum's own (`own`) among `comments` (status.mjs blockedReasonOf) when it
 * was written at or after that record, so a notice of an earlier Block never speaks for this one.
 */
export function blockNext(last, comments, n, own) {
  if (last?.kind !== "blocked") return null;
  if (BLOCK_NEXT.includes(last.next)) return last.next;
  const notice = blockedReasonOf(comments || [], n, own);
  return notice && Date.parse(notice.at) >= Date.parse(last.at) ? notice.next : null;
}

/**
 * Whether Objective `facts` (reconcile.mjs readFacts) may be resumed now, from its facts alone, and how: `{refuse:
 * {code, reason}}` (nothing is written), `{already: true}` (a person's go after its newest exit record is on the
 * timeline already), or `{writes, needsGo}`: the Draft writes (`add` when Draft is absent, then `remove`) and whether
 * the go must show on the timeline for the resume to count (after an exit a go resumes, reconcile.mjs GO_AFTER; after
 * a stop, the removal alone starts it again). `next`: the way on its newest Blocked notice records (logic.mjs
 * blockNextOf), null when none. Always `from`: its state now (`Draft` when Draft is on) and its newest exit record.
 * A live lease's holder, its expiry and a lost stage are reconcile's own reading, with Draft taken as off. A lost stage
 * (`lost`: its lease's route, the lost-stage rule's action and why, and `paused`: a local loop's stage paused under its
 * lease, which waits for that loop's serve as a lost one does) is refused while Draft is off, the rule's to
 * take; with Draft on, which holds that rule off, the verdict is Draft's removal alone, after which the rule takes it.
 */
export function resumeVerdict(facts, { next = null } = {}) {
  const { issue, lease, exits } = facts;
  const last = exits.at(-1) ?? null;
  const from = { state: issue.draft ? "Draft" : reconcile(facts).state, exit: exitOf(last) };
  const refuse = (code, reason) => ({ from, refuse: { code, reason } });
  if (!issue.open) return refuse("closed", "the issue is closed");
  if (!issue.objective) return refuse("not-objective", "it is no Objective: its Objective label is off");
  if (issue.restart) return refuse("restart", `a restart is pending (\`${RESTART_LABEL}\`): the dispatcher restarts it from the issue's text`);
  // Draft on reads as an unread go on the timeline (requeuedIn): only Draft off makes a go unread worth waiting on.
  if (lease?.unread || (facts.goUnread && !issue.draft)) return refuse("unread", lease?.why ?? "who holds it, or whether a person's go counts, could not be read for now");
  if (lease?.live) return refuse("lease", `${lease.holder} holds it for ${lease.action} until ${new Date(lease.expires).toISOString()}; a stage still runs`);
  const bare = reconcile({ ...facts, issue: { ...issue, draft: false }, go: null });
  // A local loop's lost stage waits for that machine's serve; any other's is relaunched or Blocked by the lost-stage rule.
  // No pass applies that rule while Draft is on (#1326): then the go is Draft's removal alone, and the rule takes it.
  // A local loop's stage paused under its lease (its `paused` record) is read by the same rule: it waits for that serve.
  if (bare.lost) {
    const lost = { route: lease.route, action: bare.action, why: bare.why, paused: lease.route === "local" && last?.kind === "paused" && exitedUnder(lease, exits) };
    if (issue.draft) return { from, lost, writes: ["remove"], needsGo: false };
    if (lease.route === "local" && bare.action !== "block") return { ...refuse("away", `${lost.paused ? "its stage paused on the machine whose loop holds it" : "its stage was lost with no exit record"}: ${bare.why}`), lost };
    return { ...refuse("lost", `its stage was lost with no exit record, and the lost-stage rule owns it: ${bare.why}`), lost };
  }
  if (!last) return refuse("never-ran", issue.draft ? "it is a draft no stage has run on: `pendulum start` starts it" : `no stage has run on it yet: ${bare.state}, ${bare.why}`);
  if (last.kind === "blocked" && (next === "none" || next === "replan")) return refuse(next, next === "none" ? "its Blocked notice says neither a resume nor a restart gets past this Block" : "its Blocked notice says a resume meets the same missing plan ledger; only a restart plans it again");
  const needsGo = GO_AFTER.has(last.kind);
  if (!issue.draft && !needsGo) return refuse("not-stopped", `nothing to resume: its newest exit is \`${last.kind}\`, after which it goes on by itself (${bare.state}, ${bare.action}: ${bare.why})`);
  if (!issue.draft && facts.go) return { from, already: true };
  return { from, writes: issue.draft ? ["remove"] : ["add", "remove"], needsGo };
}

/** Whether the facts read after the writes (`after`) show the resume counted: Draft off, and the go read when one is needed (resumeVerdict). */
export const resumeCounted = (after, verdict) => !!after && !after.issue.draft && (!verdict.needsGo || !!after.go);

/**
 * What a command that sends local Objective `r` on says of the serve that takes it up, from `serve` (local.mjs repoServe:
 * this clone's serve, else a live one of the repository from another checkout on this machine): while one runs or may
 * from another checkout, where (`pendulum status` there shows its stage); while one runs or may in this clone, nothing;
 * else attention.mjs noServeOf's reason and command, for the Objective's `state` and `lease` when given.
 */
export function serveNext(r, { serve = undefined, checkout = null, state = null, lease = null } = {}) {
  if (r.route !== "local") return [];
  if (serve && serve.running !== false) return serve.checkout && serve.checkout !== checkout ? [{ why: `the serve of ${r.repo} on this machine ${serve.running ? "runs" : "probably runs"} from ${serve.checkout} and takes it up`, command: `pendulum status ${r.issue} --checkout ${serve.checkout}` }] : [];
  const none = noServeOf({ local: true, state, lease }, { repo: r.repo, serve, checkout });
  return none ? [{ why: none.reason, command: none.command }] : [];
}

/**
 * The commands that follow a result `r` (its `outcome`, `refused`, `route`), ready to run, each with why: `pendulum wait`
 * on the Objective while it goes on or something else holds it, the same resume again when a read or a write may change
 * on a second try, `pendulum restart --check` for a Block only a restart gets past (then, on the user's yes, the restart: it discards work), and
 * for a local Objective what serveNext says of the serve that takes it up.
 */
export function resumeNext(r, { serve = undefined, checkout = null } = {}) {
  const repo = r.repo;
  const wait = (why) => ({ why, command: `pendulum wait ${r.issue} --repo ${repo}` });
  const again = (why) => ({ why, command: resumeCommand(r.issue, repo) });
  const serveCmd = checkout ? `pendulum serve --checkout ${checkout}` : "pendulum serve";
  const local = serveNext(r, { serve, checkout });
  // A stage the machine's loop held: while a serve of the repository runs here, serveNext's (it takes the stage up); else start one.
  const heldBy = (why) => (serve && serve.running !== false ? serveNext({ ...r, route: "local" }, { serve, checkout }) : [{ why, command: serveCmd }]);
  // Draft removed from a stage lost with no exit record (resumeVerdict `lost`): the lost-stage rule takes it from here.
  if (r.outcome === "resumed" && r.lost) {
    if (r.lost.route === "local" && r.lost.action !== "block") return [...heldBy("on the machine whose loop held it (`lost.why` names it): its serve takes the stage up again"), wait("one JSON line when it Blocks, asks a Question, goes In review, merges or closes")];
    return [wait(r.lost.action === "block" ? "the lost-stage rule Blocks it; resume after the Block" : "the lost-stage rule relaunches it or Blocks it; resume after a Block")];
  }
  if (r.outcome === "resumed" || r.outcome === "already") return [wait("one JSON line when it Blocks, asks a Question, goes In review, merges or closes"), ...local];
  if (r.outcome === "unconfirmed" || r.outcome === "failed") return [again("reads the facts again and writes only what is still missing")];
  switch (r.refused?.code) {
    case "unread":
      return [again("the read may answer on a second try")];
    case "token":
      return tokenNext(r.refused, repo, "resume again");
    case "lease":
    case "not-stopped":
    case "restart":
    case "queue":
      return [wait("it goes on by itself; this tells when it stops again")];
    case "away":
      return heldBy("on the machine whose loop held it (the reason names it): its serve takes the stage up again");
    case "lost":
      return [wait("the lost-stage rule relaunches it or Blocks it; resume after a Block")];
    case "app":
      return [
        { why: "with Pendulum's App id (its App settings page shows it), so the App's records count as Pendulum's", command: `${resumeCommand(r.issue, repo)} --app <ID>` },
        { why: "an admin saves it once, for every local command on this repository", command: `gh variable set PENDULUM_APP_ID --body <ID> --repo ${repo}` },
      ];
    case "never-ran":
      return r.from?.state === "Draft" ? [{ why: "names who vouches for its text and what blocks it, and writes nothing; without --check, only on the user's yes, it starts it", command: `pendulum start ${r.issue} --repo ${repo} --check` }] : [wait("it starts by itself; this tells when it stops")];
    case "replan":
      return [{ why: "names what a restart discards (its PR, its branch's commits and their spend, its plan) and writes nothing; without --check, only on the user's yes (the pendulum-restart skill), it restarts it to plan again from the issue's text", command: `pendulum restart ${r.issue} --repo ${repo} --check` }];
    default:
      return [];
  }
}

/**
 * A person's command refused by a read before any write (resume, stop, restart, accept-merge), as `refused`: `token`
 * when GitHub refused the command's token that read (github.mjs permissionRefused), which no second try fixes (#1492),
 * with `from` where the token came from (`tokenFrom`, local.mjs sessionTokenFrom: `{repo, file}` the saved token,
 * "file"; `{repo, env}` PENDULUM_LOCAL_TOKEN, "env"; `{repo}` the gh login, "gh") and the fix in its reason; else
 * `unread`, a read that failed for now, with the time where GitHub's request limit is why.
 */
export function unreadRefusal(what, e, tokenFrom = null) {
  // GitHub's request limit, used up: it says when it resets, so nobody tries again before (#1782).
  const until = e?.resetAt ?? (e?.waitMs > 0 ? Date.now() + e.waitMs : null);
  if (e?.rateLimited) return { code: "unread", reason: `${what} could not be read: this login's GitHub request limit is used up${until ? ` until ${clockText(until)}` : " for now"}` };
  if (!permissionRefused(e)) return { code: "unread", reason: `${what} could not be read for now` };
  const repo = tokenFrom?.repo ?? "this repository";
  const grant = `grant it access to ${repo} (https://github.com/settings/personal-access-tokens, the token's Repository access)`;
  if (tokenFrom?.file) return { code: "token", from: "file", reason: `the saved token for ${repo} (${tokenFrom.file}) cannot read ${what}: GitHub refused it (403); ${grant}, or save a new one with \`pendulum token set --repo ${repo}\`` };
  if (tokenFrom?.env) return { code: "token", from: "env", reason: `the token in ${tokenFrom.env} cannot read ${what}: GitHub refused it (403); ${grant}, or export a new one, or unset it so the saved token is read` };
  return { code: "token", from: "gh", reason: `your gh login cannot read ${what}: GitHub refused it (403); log in as a person with access to ${repo}, or save a token for it with \`pendulum token set --repo ${repo}\`` };
}

/**
 * The next command after a `token` refusal (unreadRefusal) of `repo`'s command, which `again` runs once fixed: with
 * PENDULUM_LOCAL_TOKEN set (`from` env) a saved token is not read, so its next is the variable's; else a token saved for
 * the repository, which wins over the gh login.
 */
export function tokenNext(refused, repo, again) {
  if (refused?.from === "env") return [{ why: `PENDULUM_LOCAL_TOKEN wins over a saved token: export one that reads ${repo} instead, or unset it so the saved token is read, then ${again}`, command: "unset PENDULUM_LOCAL_TOKEN" }];
  return [{ why: `a token that reads ${repo}, saved for it, then ${again}`, command: `pendulum token set --repo ${repo}` }];
}

/** The state Objective `f` (its facts) is in as reconcile draws it, what it does next and why. */
const to = (f) => {
  const d = reconcile(f);
  return { state: d.state, action: d.action, why: d.why };
};

/**
 * What an Objective with facts `f` shows once its go counts, as steps: `{to, blockers, blockersUnread}`. The dispatcher starts a Queued
 * one only once every Blocked-by dependency has closed, or the one left open has finished code to build on (#1729,
 * ahead-start.mjs), and draws it Waiting until then (#1449), so the result says so,
 * by the same rule and from the same reads (`{read: "blockers"}`, unless `counted`, its `issue_dependencies_summary`,
 * counts none). Relations that could not be read are never none: `blockers` is null and `blockersUnread` says why.
 */
export function* shownSteps(f, counted, repo) {
  const d = reconcile(f);
  if (d.state !== "Queued") return { to: to(f) };
  const issue = { issue_dependencies_summary: counted };
  if (!noBlockersCounted(issue)) {
    let relations;
    let why = "GitHub answered no list";
    try {
      relations = yield { read: "blockers" };
    } catch (e) {
      why = String(e?.message || e).slice(0, 200);
    }
    if (!Array.isArray(relations)) return { to: to(f), blockersUnread: why };
    issue.blockedBy = relations;
  }
  const open = openBlockersOf(issue, repo);
  return { to: { ...to(f), state: shownState(d, issue, []) }, blockers: { open: open.names, unseen: open.unseen } };
}

/**
 * `pendulum resume`'s reads and writes as steps (steps.mjs, answered by resumeIO): `{read: "user"}` (the caller, its
 * token's own login), `{read: "app"}` (Pendulum's App id, primed before any record is read, so the App's exit records,
 * lease and notices count as Pendulum's own; null when none is known, which refuses off the local route: code `app`), `{read: "facts"}` (`{facts, url, counted}`: reconcile.mjs readFacts, the issue's link and its `issue_dependencies_summary`), `{read: "blockers"}` (its Blocked-by relations,
 * github.mjs blockedByRelations: read once the go shows it Queued, unless GitHub counts no blocker on it), `{read:
 * "permission", actor}` (stop.mjs labelTrust's answer for the caller: true, false or "unread"), `{read: "queue", pr}`
 * (whether its open PR is in the merge queue), `{write: "add"}` and `{write: "remove"}` (Draft), unwaitSteps', `{pause: ms}` (before
 * a read back). `repo`: `OWNER/NAME`. A read that fails before any write refuses, nothing written: `token` when GitHub
 * refused the token (the facts and permission reads throw that refusal, labelTrust's `refusals`), else `unread`
 * (unreadRefusal, with `tokenFrom`); one after the writes leaves the result unconfirmed. Returns the result: `{schema, repo, issue, url, checkout, app, outcome,
 * exit, refused, from, lost, writes, go, to, blockers, blockersUnread, route, error, stopped, next}`; `lost` is resumeVerdict's (null when its
 * stage is not lost); `to` is the state it shows after the go, as the dispatcher draws it (reconcile.mjs shownState):
 * Waiting, never Queued, with an open Blocked-by dependency. `blockers` is what a Queued one waits on (`{open,
 * unseen}`: logic.mjs openBlockersOf's names and its count of blockers whose state was not read; `{open: [], unseen:
 * 0}` with none, when it stays Queued), and null when it is not Queued or its relations could not be read, which `blockersUnread` then says why; `outcome` is resumed, already, refused,
 * unconfirmed (written, the go not read back) or failed (a write failed; `error` says why); `stopped`: Draft was added
 * and not removed, so the Objective is stopped until a removal lands.
 */
export function* resumeSteps(n, { repo, checkout = null, serve = undefined, readBack = READ_BACK, tokenFrom = null }) {
  const out = { schema: RESUME_SCHEMA, repo, issue: n, url: null, checkout, app: null, outcome: null, exit: null, refused: null, from: null, lost: null, writes: [], go: null, to: null, blockers: null, blockersUnread: null, route: null, error: null, next: [] };
  const done = (outcome, more = {}) => {
    const r = { ...out, ...more, outcome, exit: RESUME_EXIT[outcome] };
    // Draft added and its removal not written: the Objective is stopped now, as a person's stop leaves it.
    r.stopped = r.writes.some((w) => w.op === "add") && !r.writes.some((w) => w.op === "remove");
    return { ...r, next: resumeNext(r, { serve, checkout }) };
  };
  // Before any write a failed read refuses, nothing written, so the result is always printed.
  const unread = (what, e) => done("refused", { refused: unreadRefusal(what, e, tokenFrom), error: String(e?.message || e).slice(0, 200) });
  let user, app, read, may, queued;
  try {
    user = yield { read: "user" };
  } catch (e) {
    return unread("the caller's login", e);
  }
  try {
    app = yield { read: "app" };
  } catch (e) {
    return unread("Pendulum's App id", e);
  }
  out.app = app ?? null;
  try {
    read = yield { read: "facts" };
  } catch (e) {
    return unread("the Objective's issue, records and PR", e);
  }
  const { facts, url, counted = null } = read;
  Object.assign(out, { url, route: facts.issue.local ? "local" : "actions" });
  const v = resumeVerdict(facts, { next: blockNext(facts.exits.at(-1), facts.read?.comments, n, (c) => pendulumNotice(c, out.app)) });
  out.from = v.from;
  out.lost = v.lost ?? null;
  // Off the local route Pendulum's records are its App's: with no App id they read as none, so any verdict on them
  // (never run, no lease) would be wrong. Closed, no Objective and a restart pending need no record.
  if (out.app === null && !facts.issue.local && !["closed", "not-objective", "restart"].includes(v.refuse?.code)) return done("refused", { refused: { code: "app", reason: "Pendulum's App id is unknown here (no --app, no PENDULUM_LOCAL_APP_ID, no local copy, and the PENDULUM_APP_ID variable not read), so its exit records, lease and notices cannot be told from anyone else's" } });
  if (v.refuse) return done("refused", { refused: v.refuse });
  try {
    may = yield { read: "permission", actor: user };
  } catch (e) {
    return unread(`whether ${user?.login} can push to ${repo}`, e);
  }
  if (may !== true) return done("refused", { refused: { code: "push", reason: may === "unread" ? `whether ${user?.login} can push to ${repo} could not be read for now` : `${user?.login} cannot push to ${repo} and is no maintainer the workflow names, so Pendulum would not count the go` } });
  try {
    queued = facts.pr?.state === "open" && (yield { read: "queue", pr: facts.pr.number });
  } catch (e) {
    return unread(`whether PR #${facts.pr.number} is in the merge queue`, e);
  }
  if (queued) return done("refused", { refused: { code: "queue", reason: `PR #${facts.pr.number} is in the merge queue: it merges, or drops out and Pendulum takes it up, by itself` } });
  if (v.already) return done("already", { go: facts.go, ...(yield* shownSteps(facts, counted, repo)) });
  for (const op of v.writes) {
    try {
      yield { write: op };
    } catch (e) {
      return done("failed", { error: `${op === "add" ? "adding" : "removing"} \`${DRAFT_LABEL}\` failed: ${String(e?.message || e).slice(0, 200)}` });
    }
    out.writes.push({ op, label: DRAFT_LABEL });
  }
  yield* unwaitSteps(facts.labels);
  let after = null;
  for (let k = 0; k < readBack.tries && !resumeCounted(after, v); k += 1) {
    try {
      if (k) yield { pause: readBack.pauseMs * 2 ** (k - 1) };
      after = (yield { read: "facts" }).facts;
    } catch (e) {
      // Written, but not read back: the writes stand, and the same resume reads again and writes only what is missing.
      return done("unconfirmed", { go: after?.go ?? null, to: after ? to(after) : null, error: `the read back failed: ${String(e?.message || e).slice(0, 200)}` });
    }
  }
  if (!resumeCounted(after, v)) return done("unconfirmed", { go: after.go, to: to(after) });
  return done("resumed", { go: after.go, ...(yield* shownSteps(after, counted, repo)) });
}

/**
 * The GitHub call of each step of resumeSteps on Objective `n` of `repo`, as the caller's token (`opts`): the caller's
 * login is Pendulum's own for this process (logic.mjs setSelf, as github.mjs primeSelf reads it), since local mode
 * writes its records as that person, and Pendulum's App is its App (logic.mjs setPendulumApp): `appId` when given (the
 * --app flag), else app-id.mjs primePendulumApp (the environment, the local copy, then the repository variable, read
 * with `appRead`'s options). `label`: the Objective label; `maxParts`: the max_parts setting (readFacts); `settings`: the
 * auto_merge and claim pause settings as the repository sets them (reconcile.mjs stateSettings).
 */
export function resumeIO(repo, n, opts, { label, maxParts, settings = {}, appId = null, appRead = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  return async (s) => {
    if (s.read === "user") {
      const u = await rest("user", opts);
      if (u?.login) setSelf(u.login);
      return u;
    }
    if (s.read === "app") {
      // One the process knows already (serve's, a caller's) stands: a read here never unsets it.
      if (pendulumAppId() !== null) return pendulumAppId();
      if (appId === null) return primePendulumApp(repo, { token: opts.token, read: appRead });
      setPendulumApp(appId);
      return appId;
    }
    if (s.read === "facts") {
      const issue = await getIssue(repo, n, opts);
      return { url: issue?.html_url ?? null, counted: issue?.issue_dependencies_summary ?? null, facts: await readFacts(repo, n, opts, { issue, label, maxParts, ...stateSettings(settings), refusals: true }) };
    }
    if (s.read === "permission") return labelTrust(repo, opts, { refusals: true })(s.actor);
    if (s.read === "queue") return inMergeQueue(repo, s.pr, opts);
    if (s.read === "blockers") return blockedByRelations(repo, n, opts);
    if (s.write === "add") return addLabels(repo, n, [DRAFT_LABEL], opts);
    if (s.write === "remove") return removeLabel(repo, n, DRAFT_LABEL, opts);
    if (s.write === "unwait") return removeLabel(repo, n, s.label, opts);
    if (s.pause) return sleep(s.pause);
    throw new Error(`resume: no such step ${JSON.stringify(s)}`);
  };
}

/**
 * Resume Objective `n` of `repo` (github.mjs repoOf) as the person whose token `opts` carries: resumeSteps made on
 * GitHub (resumeIO, with `appId` and `appRead`; `io`, a test's own steps). The one implementation of a resume: the CLI's
 * `pendulum resume` and any command that resumes an Objective after its own writes call it. Its caller's process state
 * stands: Pendulum's App id, once known, is kept (resumeIO never unsets it), and its own login (logic.mjs setSelf),
 * which the resume sets to the token's for its reads, is saved before and restored after. Returns resumeSteps' result.
 */
export async function resumeObjective(repo, n, opts, { label, maxParts, settings = {}, appId = null, appRead = {}, checkout = null, serve = undefined, readBack = READ_BACK, tokenFrom = null, io = null } = {}) {
  const self = selfLogin();
  try {
    return await drive(resumeSteps(n, { repo: repo.full, checkout, serve, readBack, tokenFrom }), io ?? resumeIO(repo, n, opts, { label, maxParts, settings, appId, appRead }));
  } finally {
    setSelf(self);
  }
}

/** A state and the stage of the exit it came from, as the line says it: `Blocked (review)`. */
const stateText = (s) => (s ? `${s.state}${s.exit?.stage ? ` (${s.exit.stage})` : ""}` : "unknown");

/** The open Blocked-by dependencies a resumed Objective waits on (the result's `blockers`), by number, as the line says them. */
export function waitsText(b) {
  const list = [...b.open, ...(b.unseen ? [`${b.unseen} issue${b.unseen === 1 ? "" : "s"} whose state was not read`] : [])];
  const one = list.length === 1 && !b.unseen;
  return `Waiting on ${list.join(", ")}, ${one ? "its open Blocked-by dependency" : "its open Blocked-by dependencies"}: it starts by itself once ${one ? "that closes, or on its pull request once that is ready with passing checks" : "they close, or, with one left open, on that one's pull request once it is ready with passing checks"}`;
}

/** What the line says when an Objective's Blocked-by dependencies could not be read (`blockersUnread`), else "". */
export const unreadBlockersText = (r) => (r.blockersUnread ? ` Its Blocked-by dependencies could not be read (${r.blockersUnread}), and nothing starts while they cannot: \`pendulum doctor\`'s \`issue dependencies\` row names the fix.` : "");

/** resumeObjective's result as the lines a person reads: what happened, from what to what (a wait on an open Blocked-by dependency by its number), and the next command. */
export function resumeText(r) {
  const next = r.next.map((x) => `${x.command} (${x.why})`).join("; ");
  const then = next ? ` Next: ${next}` : "";
  const toText = !r.to ? "" : r.to.state === "Waiting" && r.blockers ? waitsText(r.blockers) : `${r.to.state}, ${r.to.action}`;
  switch (r.outcome) {
    case "resumed":
      return `#${r.issue} resumed: ${stateText(r.from)} → ${toText}${r.lost ? `; \`${DRAFT_LABEL}\` removed, and ${r.lost.paused ? "its paused stage waits for the serve that paused it" : "the lost-stage rule takes its lost stage"} (${r.lost.why})` : ""}.${unreadBlockersText(r)}${then}\n`;
    case "already":
      return `#${r.issue} was resumed already (a person's go at ${r.go}): ${toText}; nothing written.${unreadBlockersText(r)}${then}\n`;
    case "refused":
      return `#${r.issue} not resumed, nothing written: ${r.refused.reason} (${r.refused.code}).${then}\n`;
    case "unconfirmed":
      return `#${r.issue}: ${r.writes.map((w) => (w.op === "add" ? "added" : "removed")).join(" and ")} \`${DRAFT_LABEL}\`, but ${r.error ? `${r.error}, so the go is not shown yet` : `its facts do not show the go yet (${toText})`}.${then}\n`;
    default: {
      const stopped = r.stopped ? ` It is stopped now (\`${DRAFT_LABEL}\` on) until the removal lands.` : "";
      return `#${r.issue}: ${r.error}${r.writes.length ? `, after it was ${r.writes.map((w) => (w.op === "add" ? "added" : "removed")).join(" and ")}` : ""}.${stopped}${then}\n`;
    }
  }
}
