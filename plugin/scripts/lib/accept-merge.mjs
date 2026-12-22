// `pendulum accept-merge <issue>`: a person's look at, and yes to, the merge a conflict pass built that Pendulum's
// conflict check stopped (update.mjs updateGuard), kept on GitHub as logic.mjs keptRef and, in local mode, in the
// Objective's clone (outbox.mjs setAside), and named by the Block's exit record (`kept`). Without `--accept` it only
// reads: it fetches the merge into the person's clone (no checkout, no hook), checks it is a merge of the PR's head and
// the default branch, and shows each hunk the check doubted: this side's change, the other side's change to the same
// lines, the merged lines, and kept.mjs's exact-line facts. With `--accept <sha>` (that merge's full sha, the person's
// yes) it runs those checks again, refuses what a resume would refuse and a merge whose generated files no regeneration
// check ran on, pushes the merge as the PR's branch through Pendulum's own push (outbox.mjs: protected paths, the setup
// guard, the secret scan, Git LFS, a lease on the head it read, read back), resumes the Objective (resume.mjs
// resumeObjective) and deletes the kept ref. Decided on structure only: the exit record, the lease, the PR's head and
// git's objects.
import { hostname } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resumeCommand } from "./activation.mjs";
import { pendulumNotice } from "./answer-check.mjs";
import { rest } from "./github.mjs";
import { keptRef } from "./logic.mjs";
import { addedOf, hunkView, hunksOf, lineCounts, linesMissing, restorable, subsOf } from "./kept.mjs";
import { openOutbox } from "./outbox.mjs";
import { exec } from "./proc.mjs";
import { reconcile } from "./reconcile.mjs";
import { RESUME_EXIT, blockNext, resumeIO, resumeNext, resumeObjective, resumeVerdict, tokenNext, unreadRefusal } from "./resume.mjs";
import { drive } from "./steps.mjs";
import { dropKept } from "./stop.mjs";

/** The JSON schema of `pendulum accept-merge --json`: its name and major version. */
export const ACCEPT_MERGE_SCHEMA = "pendulum-accept-merge/1";
/** The exit codes: shown, or accepted and resumed; refused, nothing written; pushed, but the resume not counted (yet). */
export const ACCEPT_MERGE_EXIT = Object.freeze({ shown: 0, accepted: 0, refused: 1, unconfirmed: 2 });
/** Where the person's clone holds the kept merge it fetched (no branch, no checkout). */
export const acceptRef = (n) => `refs/pendulum/accept-merge/${n}`;
/** The refusals of Pendulum's push (outbox.mjs box.errorKind) named as their own codes; any other is `push`. */
const PUSH_REFUSALS = Object.freeze(["protected", "secret", "moved"]);
/** The most of the merged file shown around each hunk, in lines either side and in bytes. */
const VIEW = Object.freeze({ context: 3, max: 64 * 1024 });

/** The show command, and the accept command for `sha`, as the output names them (inputs echoed). */
const showCommand = (n, repo) => `pendulum accept-merge ${n} --repo ${repo}`;
const acceptCommand = (n, repo, sha) => `${showCommand(n, repo)} --accept ${sha}`;

/**
 * The commands that follow a result `r`, each with why: the accept on the user's yes after a show; resume's own after an
 * accept; the same resume after a push the resume did not count yet; for a refusal, the way its code leaves.
 */
export function acceptMergeNext(r, { serve = undefined, checkout = null } = {}) {
  const { issue: n, repo } = r;
  const wait = (why) => ({ why, command: `pendulum wait ${n} --repo ${repo}` });
  const resume = (why) => ({ why, command: resumeCommand(n, repo) });
  const again = resume("leave this merge: the work stage merges the default branch again and runs a new conflict pass, and its own checks");
  if (r.outcome === "shown")
    return r.generated.length
      ? [{ ...again, why: `leave this merge: it takes ${r.defaultBranch}'s side of generated files no regeneration check ran on, so it is not offered to accept; the work stage merges again and regenerates them` }]
      : [{ why: "only on the user's yes, once they have read the hunks above: Pendulum's push checks run on this merge, it is pushed as the PR's branch with a lease on its head, and the Objective resumes", command: acceptCommand(n, repo, r.kept.sha) }, { ...again, why: `or ${again.why}` }];
  if (r.outcome === "accepted") return r.resumed?.next ?? [wait("one JSON line when it Blocks, asks a Question, goes In review, merges or closes")];
  if (r.outcome === "unconfirmed")
    return r.pushed?.confirmed === false
      ? [{ why: "the push's answer was lost, or GitHub's branch did not read back as the merge: this reads the branch again, pushes nothing once it is the merge, and resumes", command: acceptCommand(n, repo, r.kept.sha) }]
      : [resume("the merge is pushed; this reads the facts again and writes only what is still missing")];
  switch (r.refused?.code) {
    case "shallow":
      return [
        { why: "fetches the history the shallow clone left out, which the hunks and Pendulum's push read", command: checkout ? `git -C ${checkout} fetch --unshallow` : "git fetch --unshallow" },
        { why: "then this again, in the same clone", command: r.accept ? acceptCommand(n, repo, r.accept) : showCommand(n, repo) },
      ];
    case "token":
      return tokenNext(r.refused, repo, "this again");
    case "no-kept":
      return [{ why: "the Objective's open issues with each Block's reason and way on", command: `pendulum status --repo ${repo}` }];
    case "not-blocked":
      return [wait("it goes on by itself; this tells when it stops again")];
    case "unreachable":
      return r.kept?.host ? [{ why: `on ${r.kept.host}, in the clone whose \`.pendulum/${n}/repo\` keeps it`, command: showCommand(n, repo) }] : [resume("nothing holds the merge now: the work stage merges again")];
    case "parents":
    case "moved":
      return [resume("the PR's branch is not where this merge was built: the work stage merges the default branch into it again")];
    case "sha":
      return [{ why: "shows the kept merge with its full sha, to read before a yes", command: showCommand(n, repo) }];
    case "protected":
    case "secret":
    case "push":
    case "regenerate":
      return [again];
    case "app":
      return [
        { why: "with Pendulum's App id (its App settings page shows it), so the App's records count as Pendulum's", command: `${showCommand(n, repo)} --app <ID>` },
        { why: "an admin saves it once, for every local command on this repository", command: `gh variable set PENDULUM_APP_ID --body <ID> --repo ${repo}` },
      ];
    default:
      return resumeNext({ ...r, outcome: "refused" }, { serve, checkout });
  }
}

/**
 * `pendulum accept-merge`'s reads and writes as steps (steps.mjs, answered by acceptMergeIO): `{git: "shallow"}` (whether
 * the person's clone is shallow, read first: its history stops at a boundary, so the hunks cannot be read past it and
 * Pendulum's push cannot build on its objects; refused as `shallow`), `{read: "user"}`, `{read:
 * "app"}`, `{read: "facts"}` and `{read: "permission", actor}` as resume.mjs resumeSteps reads them; `{read: "head"}`
 * (GitHub's `pendulum/<n>`, "" when there is none); `{git: "fetch", kept}` (the merge into the clone: `{source}`,
 * `clone` or `ref`, or null when neither holds it); `{git: "parents", sha}`; `{git: "show", kept}` (the doubted hunks,
 * keptView); `{git: "forget"}` (the fetched merge's ref out of the clone, once whatever follows the fetch ends);
 * `{write: "push", kept, head}` (outbox.mjs push of the merge: `{ok, head}`, or `{ok: false, kind, error}`, `kind`
 * "unconfirmed" when it may have landed); `{write: "resume"}` (resume.mjs resumeObjective's result); `{write:
 * "drop-kept", kept}`. `accept`: the sha the user said yes to, or null to show. GitHub's branch already at the merge (an
 * earlier accept whose push was not confirmed) is pushed no more, only resumed. Returns `{schema, repo, issue, url, pr,
 * accept, outcome, exit, refused, kept: {sha, from, onto, source, host, ref, omitted}, generated, defaultBranch, paths,
 * pushed: {branch, sha, confirmed}, resumed, dropped, error, next}`; `outcome` shown, accepted, refused or unconfirmed.
 */
export function* acceptMergeSteps(n, { repo, accept = null, defaultBranch = "the default branch", checkout = null, serve = undefined, tokenFrom = null }) {
  const out = { schema: ACCEPT_MERGE_SCHEMA, repo, issue: n, url: null, pr: null, accept, outcome: null, exit: null, refused: null, kept: null, generated: [], defaultBranch, paths: [], pushed: null, resumed: null, dropped: null, error: null, next: [] };
  const done = (outcome, more = {}) => {
    const r = { ...out, ...more, outcome, exit: ACCEPT_MERGE_EXIT[outcome] };
    return { ...r, next: acceptMergeNext(r, { serve, checkout }) };
  };
  const refuse = (code, reason, more = {}) => done("refused", { refused: { code, reason }, ...more });
  const unread = (what, e) => done("refused", { refused: unreadRefusal(what, e, tokenFrom), error: String(e?.message || e).slice(0, 200) });
  let shallow;
  try {
    shallow = yield { git: "shallow" };
  } catch (e) {
    return unread("whether the clone is shallow", e);
  }
  if (shallow) return refuse("shallow", `the clone${checkout ? ` at ${checkout}` : ""} is shallow: the hunks need the history it left out, and Pendulum's push builds on its objects`);
  let user, app, read;
  try {
    user = yield { read: "user" };
    app = yield { read: "app" };
    read = yield { read: "facts" };
  } catch (e) {
    return unread("the caller, Pendulum's App id or the Objective's records", e);
  }
  const { facts, url } = read;
  Object.assign(out, { url, pr: facts.pr?.number ?? null });
  // Off the local route Pendulum's records are its App's: with no App id its exit records cannot be told from anyone's.
  if ((app ?? null) === null && !facts.issue.local) return refuse("app", "Pendulum's App id is unknown here (no --app, no PENDULUM_LOCAL_APP_ID, no local copy, and the PENDULUM_APP_ID variable not read), so its exit records cannot be told from anyone else's");
  const last = facts.exits.at(-1) ?? null;
  const record = last?.kind === "blocked" ? (last.kept ?? null) : null;
  // Its ref only when it is this Objective's own (logic.mjs keptRef): no other ref is read or deleted.
  const kept = record && { ...record, ref: record.ref === keptRef(n) ? record.ref : null };
  if (!kept) return refuse("no-kept", last?.kind === "blocked" ? "its Block keeps no merge of a conflict pass (only one Pendulum's conflict check stopped is kept)" : "it is not Blocked on a merge Pendulum kept: its newest exit record is no Block");
  out.kept = { sha: kept.sha, from: kept.from, onto: kept.onto, source: null, host: kept.host, ref: kept.ref, omitted: kept.omitted };
  out.generated = kept.generated;
  if (facts.lease?.live) return refuse("lease", `${facts.lease.holder} holds it for ${facts.lease.action}; a stage still runs`);
  const state = reconcile(facts).state;
  if (state !== "Blocked") return refuse("not-blocked", `it is ${state} now, not Blocked`);
  try {
    let got;
    try {
      got = yield { git: "fetch", kept };
    } catch (e) {
      return unread(`the kept merge ${kept.sha.slice(0, 7)}`, e);
    }
    if (!got) return refuse("unreachable", kept.ref ? `GitHub's ${kept.ref} no longer holds ${kept.sha.slice(0, 7)}${kept.host ? `, and only ${kept.host}'s Objective clone may` : ""}` : `${kept.sha.slice(0, 7)} is kept only in the Objective's clone on ${kept.host}${kept.host === hostname() ? ", which no longer holds it" : ""}`);
    out.kept.source = got.source;
    return yield* fetched(n, { kept, accept, last, facts, app, user, repo, out, done, refuse, unread });
  } finally {
    // The person's clone keeps no ref of the merge once this ends, whatever it ended on (a fetch of another commit too).
    try {
      yield { git: "forget" };
    } catch {
      // A ref left behind is harmless: the next fetch overwrites it.
    }
  }
}

/** acceptMergeSteps once the merge is fetched into the person's clone: its checks, the show, and the accept. */
function* fetched(n, { kept, accept, last, facts, app, user, repo, out, done, refuse, unread }) {
  let parents, head;
  try {
    parents = yield { git: "parents", sha: kept.sha };
    head = yield { read: "head" };
  } catch (e) {
    return unread("the merge's parents or the PR's branch", e);
  }
  if ((parents || []).join(" ") !== `${kept.from} ${kept.onto}`) return refuse("parents", `${kept.sha.slice(0, 7)} is no merge of ${kept.from.slice(0, 7)} and ${kept.onto.slice(0, 7)}`);
  // The branch on GitHub must be where the merge was built from (a merge is kept only of the head GitHub held): any other
  // head moved it, or it is gone, and a head someone rewound would get its removed commits back. The merge itself there
  // is an earlier accept's push.
  const landed = head === kept.sha;
  if (head !== kept.from && !landed) return refuse("moved", head ? `\`pendulum/${n}\` is at ${head.slice(0, 7)} on GitHub, not ${kept.from.slice(0, 7)}, the head this merge was built on` : `\`pendulum/${n}\` is gone from GitHub`);
  if (accept === null) {
    try {
      return done("shown", { paths: yield { git: "show", kept } });
    } catch (e) {
      return unread(`the hunks of ${kept.sha.slice(0, 7)}`, e);
    }
  }
  if (accept !== kept.sha) return refuse("sha", `--accept ${accept} is not the kept merge, ${kept.sha}`);
  // The regeneration check runs the repository's command, which only a stage runs, in its sandbox: a merge that took the
  // default branch's side of generated files it never ran on is not pushed.
  if (out.generated.length) return refuse("regenerate", `it takes ${out.defaultBranch}'s side of ${out.generated.length} generated file(s) no regeneration check ran on`);
  // Nothing is pushed that a resume would not then take up: its refusals first, on the same facts.
  const v = resumeVerdict(facts, { next: blockNext(last, facts.read?.comments, n, (c) => pendulumNotice(c, app ?? null)) });
  if (v.refuse) return refuse(v.refuse.code, v.refuse.reason);
  let may;
  try {
    may = yield { read: "permission", actor: user };
  } catch (e) {
    return unread(`whether ${user?.login} can push to ${repo}`, e);
  }
  if (may !== true) return refuse("push", may === "unread" ? `whether ${user?.login} can push to ${repo} could not be read for now` : `${user?.login} cannot push to ${repo} and is no maintainer the workflow names`);
  if (landed) out.pushed = { branch: `pendulum/${n}`, sha: head, confirmed: true };
  else {
    const pushed = yield { write: "push", kept, head };
    if (pushed?.kind === "unconfirmed") return done("unconfirmed", { pushed: { branch: `pendulum/${n}`, sha: null, confirmed: false }, error: String(pushed.error || "").slice(0, 300) });
    if (!pushed?.ok) return refuse(PUSH_REFUSALS.includes(pushed?.kind) ? pushed.kind : "push", `nothing was pushed: ${pushed?.error || "the push failed"}`);
    out.pushed = { branch: `pendulum/${n}`, sha: pushed.head, confirmed: true };
  }
  const r = yield { write: "resume" };
  out.resumed = { outcome: r.outcome, exit: r.exit, refused: r.refused, to: r.to, next: r.next };
  if (kept.ref) {
    try {
      yield { write: "drop-kept", kept };
      out.dropped = kept.ref;
    } catch (e) {
      out.error = `${kept.ref} was not deleted: ${String(e?.message || e).slice(0, 200)}`;
    }
  }
  return done(r.exit === RESUME_EXIT.resumed ? "accepted" : "unconfirmed");
}

/** git in the person's clone `dir`: no hook, no prompt, no replace refs. */
export const cloneGit = (dir, env = process.env) => (args, o = {}) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args], { env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" }, maxBytes: 64 * 1024 * 1024, ...o });

/**
 * The hunks the conflict check doubted in `kept` (logic.mjs keptMergeOf), read with `git` (cloneGit) from the clone that
 * holds the merge: for each doubted path, each named hunk of its side's diff from the merge base (all of them when the
 * path was decided whole), `{side, at, header, ours, theirs, merged, lines, missing}`: `ours` the hunk (that side's
 * change), `theirs` the other side's hunks over the same base lines, `merged` the merge's lines around where the hunk
 * applies (kept.mjs hunkView; `lines` {from, to, total}; null when the merge has no such file), `missing` the lines it
 * adds that the merge holds fewer times than both sides need (kept.mjs linesMissing).
 */
export async function keptView(git, kept) {
  const paths = [];
  for (const { p, placed, mine, theirs, files, moves } of await keptSides(git, kept)) {
    const counts = lineCounts(files);
    const hunks = namedHunks(p, mine).map(({ at, h }) => {
      const end = h.from + Math.max(h.count, 1);
      const over = theirs.filter((t) => t.from < end && t.from + Math.max(t.count, 1) > h.from);
      const view = files.head === null ? null : hunkView({ file: files.head, hunk: h, moves, max: VIEW.max, context: VIEW.context, whole: false });
      return { side: p.side, at, header: h.header, ours: h.text, theirs: over.map((t) => t.text).join("\n"), merged: view?.file ?? null, lines: view?.lines ?? null, missing: linesMissing(addedOf(h), counts) };
    });
    paths.push({ path: p.path, side: p.side, ...(placed ? { placed } : {}), hunks });
  }
  return paths;
}

/** The hunks a kept merge's record names for path `p`, of its side's diff `mine`: all of them when it names none. */
const namedHunks = (p, mine) => (p.hunks.length ? p.hunks.map((h) => ({ at: h.at, h: mine.find((m) => m.header === h.header) ?? mine[h.at - 1] })).filter((x) => x.h) : mine.map((h, i) => ({ at: i + 1, h })));

/**
 * #1395: whether the conflict check as it is now settles Objective's kept merge `kept` (logic.mjs keptMergeOf) from the
 * text, read with `git` (cloneGit) from a clone that holds it: every path it doubted names its hunks, none left out, and
 * every hunk named holds lines the other side left alone that the merge does not have as their side does (kept.mjs
 * restorable): lines the check puts back itself (outbox.mjs restore) instead of Blocking. Such a Block needs no person:
 * the work stage merges again, and its check restores them. False for any other, a merge the check Blocked on
 * with nothing left to restore included, so no Block of the check as it is now is ever taken up again for this.
 */
export async function keptSettles(git, kept) {
  if (!kept?.paths?.length || kept.omitted?.paths || kept.omitted?.hunks || kept.paths.some((p) => !p.hunks.length)) return false;
  for (const { p, mine, files, diff, ids, other } of await keptSides(git, kept)) {
    if ([files.before, files.after, files.other, files.head].includes(null)) return false;
    const u0 = ["-U0", "--inter-hunk-context=0"];
    const [own, theirs, toHead] = [await diff(ids.base, ids[p.side], u0), await diff(ids.base, ids[other], u0), await diff(ids.base, ids.merged, u0)];
    const named = namedHunks(p, mine);
    if (named.length !== p.hunks.length) return false;
    if (!named.every(({ h }) => restorable({ subs: subsOf(h, own), mine: own, other: theirs, toHead, base: files.before, after: files.after, head: files.head }).length)) return false;
  }
  return true;
}

/**
 * keptSettles for Objective `n` in the clone `dir`: the kept merge fetched as acceptMergeIO fetches it (this machine's
 * Objective clone, else GitHub's kept ref), read, and its ref dropped. False when nothing holds it.
 */
export async function keptSettlesIn(repo, n, opts, { dir, kept }) {
  const record = kept && { ...kept, ref: kept.ref === keptRef(n) ? kept.ref : null };
  if (!record) return false;
  const io = acceptMergeIO(repo, n, opts, { dir, context: null });
  try {
    return !!(await io({ git: "fetch", kept: record })) && (await keptSettles(cloneGit(dir), record));
  } finally {
    await io({ git: "forget" }).catch(() => {});
  }
}

/** Each doubted path of `kept` with both sides' diffs from the merge base and its four files, read with `git`. */
async function keptSides(git, kept) {
  const mb = await git(["merge-base", kept.from, kept.onto]);
  if (mb.code !== 0) throw new Error(`git merge-base failed: ${String(mb.stderr).trim().slice(0, 200)}`);
  const base = mb.stdout.trim();
  const blobAt = async (rev, p) => {
    const r = await git(["rev-parse", "-q", "--verify", `${rev}:${p}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const text = async (id) => (id ? (await git(["cat-file", "blob", id])).stdout : null);
  // The empty blob, written once: git diffs only objects it holds.
  const empty = (await git(["hash-object", "-t", "blob", "-w", "--stdin"], { input: "" })).stdout.trim();
  // Hunks grouped as the conflict check's mirror groups them (outbox.mjs: no global or system config, git's defaults),
  // whatever the person's config sets: its own options, and no config but the clone's, which these options override.
  const pinned = { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" } };
  const diff = async (a, b, extra = ["-U3", "--inter-hunk-context=0"]) => {
    const r = await git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--indent-heuristic", "--diff-algorithm=myers", ...extra, a || empty, b || empty], pinned);
    return hunksOf(r.stdout);
  };
  const sides = [];
  for (const p of kept.paths) {
    const ids = { base: await blobAt(base, p.path), branch: await blobAt(kept.from, p.path), main: await blobAt(kept.onto, p.path), merged: null };
    // #1576: this side's file where the merge has it.
    const placed = p.placed ? await blobAt(kept.sha, p.placed) : null;
    ids.merged = placed ?? (await blobAt(kept.sha, p.path));
    const other = p.side === "main" ? "branch" : "main";
    const mine = await diff(ids.base, ids[p.side]);
    const theirs = await diff(ids.base, ids[other]);
    const files = { before: await text(ids.base), after: await text(ids[p.side]), other: await text(ids[other]), head: await text(ids.merged) };
    const moves = await diff(ids.base, ids.merged, ["-U0", "--inter-hunk-context=0"]);
    sides.push({ p, placed: placed ? p.placed : null, ids, other, mine, theirs, files, moves, diff });
  }
  return sides;
}

/**
 * The GitHub and git call of each step of acceptMergeSteps on Objective `n` of `repo`, as the caller's token (`opts`),
 * in the person's clone `dir`: resume.mjs resumeIO's reads; the kept merge fetched into acceptRef from this machine's
 * Objective clone (`.pendulum/<n>/repo`, its `pendulum/<n>-conflict-pass` branch) when `kept.host` is this machine, else
 * from GitHub's kept ref; the push through Pendulum's outbox (outbox.mjs openOutbox, the clone's objects as its seed,
 * `push()`: what `context()` gives, {defaultBranch, protectedList, setup, author, base}); the resume (resumeObjective,
 * with `resumeWith`); the kept ref deleted (stop.mjs dropKept); the clone's fetched ref deleted.
 */
export function acceptMergeIO(repo, n, opts, { dir, here = hostname(), context, resumeWith = {}, git = cloneGit(dir) }) {
  const reads = resumeIO(repo, n, opts, resumeWith);
  const local = join(dir, ".pendulum", String(n), "repo");
  return async (s) => {
    if (s.read === "head") {
      try {
        return (await rest(`repos/${repo.full}/git/ref/heads/pendulum/${n}`, opts))?.object?.sha ?? "";
      } catch (e) {
        if (e.status === 404) return "";
        throw e;
      }
    }
    if (s.read) return reads(s);
    if (s.git === "shallow") {
      // git's own mark of a shallow clone, the file the outbox checks before borrowing a seed's objects.
      const r = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (r.code !== 0) throw new Error(`git rev-parse --git-common-dir failed: ${String(r.stderr).trim().slice(0, 200)}`);
      return existsSync(join(r.stdout.trim(), "shallow"));
    }
    if (s.git === "fetch") {
      const at = async (from, src) => (await git(["fetch", "-q", "--no-tags", from, `+${src}:${acceptRef(n)}`])).code === 0 && (await git(["rev-parse", "-q", "--verify", `${acceptRef(n)}^{commit}`])).stdout.trim() === s.kept.sha;
      if (s.kept.host === here && existsSync(local) && (await at(local, `refs/heads/pendulum/${n}-conflict-pass`))) return { source: "clone" };
      if (s.kept.ref && (await at("origin", s.kept.ref))) return { source: "ref" };
      return null;
    }
    if (s.git === "parents") return (await git(["rev-list", "--parents", "-n", "1", s.sha])).stdout.trim().split(" ").slice(1);
    if (s.git === "show") return keptView(git, s.kept);
    if (s.git === "forget") return (await git(["update-ref", "-d", acceptRef(n)])).code === 0;
    if (s.write === "push") return acceptPush({ dir, git, remote: `https://github.com/${repo.full}.git`, branch: `pendulum/${n}`, sha: s.kept.sha, head: s.head, token: opts.token, ...(await context()) });
    if (s.write === "resume") return resumeObjective(repo, n, opts, resumeWith);
    if (s.write === "drop-kept") return dropKept(repo, n, opts);
    throw new Error(`accept-merge: no such step ${JSON.stringify(s)}`);
  };
}

/**
 * Push `sha` as `branch` of `remote` through Pendulum's own push (outbox.mjs box.push: protected paths, the setup guard,
 * the secret scan on the values this process holds, Git LFS, a lease on GitHub's head, read back), from a mirror that
 * borrows the clone's objects, writing no branch of the clone (`personClone`). Refused when GitHub's head is no longer
 * `head` (the one the checks read). `{ok, head}` (`head` what GitHub's branch is now), or `{ok: false, kind, error}`:
 * `kind` box.errorKind, `moved`, or `unconfirmed` when the push may have landed (it threw, or did not read back).
 */
export async function acceptPush({ dir, git, remote, branch, sha, head, token, defaultBranch, protectedList = [], setup = "", setupContext = {}, author = null, base }) {
  const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
  const box = await openOutbox({ branch, defaultBranch, checkout: dir, remote, token: () => token, agentEnv: process.env, local: true, seed: common, protectedList, setup, setupContext, base, personClone: true });
  try {
    if (author) box.author = author;
    if ((box.expected() || "") !== (head || "")) return { ok: false, kind: "moved", error: `${branch} moved on GitHub to ${(box.expected() || "nothing").slice(0, 7)} after it was read` };
    let pushed;
    try {
      pushed = await box.push({ sha });
    } catch (e) {
      return { ok: false, kind: "unconfirmed", error: String(e?.message || e).slice(0, 300) };
    }
    if (!pushed) return { ok: false, kind: box.errorKind || "", error: box.error };
    return { ok: true, head: box.head };
  } finally {
    box.close();
  }
}

/**
 * Accept or show Objective `n`'s kept merge (`accept`: the sha said yes to, null to show) in the person's clone `dir`:
 * acceptMergeSteps made on GitHub and git (acceptMergeIO; `io`, a test's own steps). Returns its result.
 */
export async function acceptMerge(repo, n, opts, { dir, accept = null, defaultBranch, context, resumeWith = {}, checkout = null, serve = undefined, tokenFrom = null, io = null }) {
  return drive(acceptMergeSteps(n, { repo: repo.full, accept, defaultBranch, checkout: checkout ?? dir, serve, tokenFrom }), io ?? acceptMergeIO(repo, n, opts, { dir, context, resumeWith }));
}

/** Repository text as one terminal-safe block: control, bidi-override and zero-width characters shown as escapes. */
const printable = (t) => String(t ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
const indent = (t) => printable(t).split("\n").map((l) => `    ${l}`).join("\n");

/** acceptMerge's result as the lines a person reads: each doubted hunk, then what happened and the next command. */
export function acceptMergeText(r) {
  const next = r.next.map((x) => `${x.command} (${x.why})`).join("; ");
  const then = next ? ` Next: ${next}` : "";
  const k = r.kept;
  const whose = (side) => (side === "main" ? `${r.defaultBranch}'s` : "the branch's");
  switch (r.outcome) {
    case "shown": {
      const blocks = r.paths.flatMap((p) =>
        p.hunks.map((h) =>
          [
            `${printable(p.path)}, hunk ${h.at} of ${whose(h.side)} change (${printable(h.header)}):`,
            `  ${whose(h.side)} change:\n${indent(h.ours)}`,
            `  ${whose(h.side === "main" ? "branch" : "main")} change to the same lines:\n${h.theirs ? indent(h.theirs) : "    (none)"}`,
            `  the merge${p.placed ? `, at ${printable(p.placed)}` : ""}${h.lines ? ` (lines ${h.lines.from} to ${h.lines.to} of ${h.lines.total})` : ""}:\n${h.merged === null ? "    (no such file in the merge)" : indent(h.merged)}`,
            h.missing.length ? `  lines it adds that the merge holds fewer times than both sides need:\n${indent(h.missing.join("\n"))}` : "  the merge holds every line it adds as often as both sides need",
          ].join("\n"),
        ),
      );
      const count = r.paths.reduce((s, p) => s + p.hunks.length, 0);
      const files = [...new Set(r.paths.map((p) => printable(p.path)))].join(", ");
      const what = count ? `${count} doubted hunk${count > 1 ? "s" : ""} in ${files}, above` : "no doubted hunk named";
      const more = k.omitted.paths || k.omitted.hunks ? ` The record left out ${k.omitted.paths} more path(s) and ${k.omitted.hunks} more hunk(s) the check doubted: \`git diff ${k.from.slice(0, 7)} ${k.sha.slice(0, 7)}\` and \`git diff ${k.onto.slice(0, 7)} ${k.sha.slice(0, 7)}\` show the whole merge's change to each side.` : "";
      const gen = r.generated.length ? ` It takes ${r.defaultBranch}'s side of generated files no regeneration check ran on (${r.generated.map(printable).join(", ")}), so it cannot be accepted.` : "";
      return `${blocks.length ? `${blocks.join("\n\n")}\n\n` : ""}#${r.issue}: ${k.sha.slice(0, 7)} (${r.defaultBranch} ${k.onto.slice(0, 7)}, the PR's head ${k.from.slice(0, 7)}, from ${k.source === "clone" ? "this machine's Objective clone" : k.ref}): ${what}.${more}${gen}${then}\n`;
    }
    case "accepted":
      return `#${r.issue}: ${k.sha.slice(0, 7)} pushed as ${r.pushed.branch} (now ${r.pushed.sha.slice(0, 7)}), resumed: ${r.resumed.to ? `${r.resumed.to.state}, ${r.resumed.to.action}` : r.resumed.outcome}${r.dropped ? `; ${r.dropped} deleted` : ""}${r.error ? `; ${r.error}` : ""}.${then}\n`;
    case "unconfirmed":
      if (r.pushed?.confirmed === false) return `#${r.issue}: the push of ${k.sha.slice(0, 7)} as ${r.pushed.branch} is not confirmed: it may have landed (${r.error || "no answer"}).${then}\n`;
      return `#${r.issue}: ${k.sha.slice(0, 7)} pushed as ${r.pushed.branch}, but the resume ${r.resumed?.refused ? `was refused: ${r.resumed.refused.reason}` : "is not read back yet"}.${then}\n`;
    default:
      return `#${r.issue}: nothing written: ${r.refused.reason} (${r.refused.code}).${then}\n`;
  }
}
