// What readReport hands buildReport, built from a repository's GitHub data given as plain values by the same deciders
// readReport makes its reads with (report.mjs): no request is made and nothing answers in GitHub's place. The report
// tests (report, report-compare, report-fields, report-proposals) describe a repository as a world `w`:
// - `issues`, `comments` (each with its `issue_url`), `pulls` (newest updated first, as the period's PR list reads);
// - `artifacts`: by name, each artifact as GitHub lists it with the usage `record` its download gives;
// - `permissions`: each comment author's or labeller's permission by login, or 403 where the token may not read it;
// - `timelines` (by issue, with `timelineStatus` an issue's refused read: 403 or 404) and `parents` (by issue, its sub-issues).
import { BudgetStop, Budget, DEFAULT_MAX_CALLS, buildReport, reportModels, reportScope, armCounted, armVerdict, artifactVerdict, authorVerdict, authorsToRead, cutOf, latestLabeled, localRecords, markerIssue, mergedThreads, oldCardsWanted, olderPullsWanted, ownPredicate, permissionRefused, pullsStopEarly, pushedBy, recordFields, summariesOf, threadsToRead, usageRecordOf, vettedLabels, wantedArtifacts } from "../../scripts/lib/report.mjs";
import { clockRenamed, labelTime } from "../../scripts/lib/finish-card.mjs";
import { labelsVouched } from "../../scripts/lib/objective-trust.mjs";
import { DEFAULTS } from "../../scripts/lib/inputs.mjs";
import { loginKey, setSelf } from "../../scripts/lib/logic.mjs";
import { parseArgs } from "../../scripts/local.mjs";

const ms = (at) => (at ? Date.parse(at) : NaN);
const onIssue = (c, n) => new RegExp(`/issues/${n}$`).test(c.issue_url || "");
const labelled = (i, label) => (i.labels || []).some((l) => String(l?.name ?? l).toLowerCase() === label.toLowerCase());

/**
 * readReport's return value for world `w` over `scope` (report.mjs reportScope). `app`: Pendulum's App id, else
 * `appRead` (report.mjs reportAppId's answer: {app, appFrom, appWhy, appNotId}); `login`: the token's own login (null:
 * not read); `self`, `by`, `stages` and `checkout` as readReport takes them; `maxCalls` and `stopBefore`, the read a call
 * budget stops the report before (`permissions`, `pulls`: an older Objective's branch PRs, `comments`: a merged
 * Objective's thread, `timelines`: an old finish card's), as readReport's catch then leaves it.
 */
export async function readOf(w, scope, { repo, app = null, appRead = null, login = null, self = [], by = [], stages = false, checkout = null, maxCalls = DEFAULT_MAX_CALLS, stopBefore = null } = {}) {
  const taken = appRead ?? { app, appFrom: app !== null ? "flag" : "unset", appWhy: null, appNotId: false };
  const source = { stopped: null, comments: 0, pullsRead: false, artifactsRead: new Set(), artifacts: { listed: 0, downloaded: 0, cached: 0, expired: 0, noResult: 0, failed: 0, unreadable: 0, foreign: 0 }, foreignIssues: new Set(), cut: new Map(), threadsWhole: new Set(), localRecords: 0, selfKnown: !!login, login, appFrom: taken.appFrom, appWhy: taken.appWhy, appNotId: taken.appNotId };
  const issues = new Map();
  const pulls = [];
  const comments = [];
  const artifacts = new Map();
  const local = new Map();
  const localOf = (n) => {
    if (!local.has(n)) local.set(n, localRecords(checkout, n));
    return local.get(n);
  };
  const setMode = scope.issues.length > 0 || !!scope.label || !!scope.parent || !!scope.compare;
  const arms = vettedLabels(scope).map((label) => ({ label, listed: [], trusted: [], untrusted: [], unverifiable: [] }));
  const started = new Map();
  const renamed = new Set();
  const timelines = new Set();
  const authors = new Map();
  const permissions = new Map();
  const forbidden = new Set();
  const stop = (what) => {
    if (stopBefore === what) throw new BudgetStop(what, 0, maxCalls);
  };
  const readPermission = (key) => {
    const p = w.permissions?.[key];
    if (typeof p === "number") {
      if (!permissionRefused({ status: p })) throw Object.assign(new Error(`HTTP ${p}`), { status: p });
      permissions.set(key, null);
      forbidden.add(key);
    } else permissions.set(key, p ?? null);
  };
  const unread = () => authorsToRead(comments, { app: taken.app, setMode, issues, authors });
  const vouch = () => {
    const want = unread();
    if (want.some((l) => !permissions.has(l))) stop("permissions");
    for (const l of want) {
      if (!permissions.has(l)) readPermission(l);
      authors.set(l, authorVerdict(l, { permissions, forbidden }));
    }
  };
  const take = (list) => {
    const seen = new Set(comments.map((c) => c.id));
    for (const c of list) if (!seen.has(c.id)) comments.push(c);
  };
  const branch = (n) => w.pulls.filter((p) => p.head?.ref === `pendulum/${n}`);
  let floor = null;
  let threadsLeft = null;
  const mine = () => ownPredicate(taken.app, self, authors);
  try {
    if (scope.issues.length) {
      for (const n of scope.issues) {
        const i = w.issues.find((x) => x.number === n);
        if (!i) continue;
        issues.set(n, i);
        take(w.comments.filter((c) => onIssue(c, n)));
        source.threadsWhole.add(n);
      }
      vouch();
      for (const n of issues.keys()) pulls.push(...branch(n));
      source.pullsRead = true;
    } else {
      const listed = (label) => w.issues.filter((i) => labelled(i, label));
      if (scope.label) for (const i of listed(scope.label)) issues.set(i.number, i);
      for (const label of scope.compare ?? []) {
        for (const i of listed(label)) {
          issues.set(i.number, i);
          arms.find((a) => a.label === label).listed.push(i.number);
        }
      }
      if (arms.length) {
        if (scope.label) arms[0].listed = [...issues.keys()];
        await vetArms(w, arms, { repo, issues, started, renamed, timelines, permissions, forbidden, readPermission, mine: mine() });
        for (const n of [...issues.keys()]) if (!armCounted(arms, n)) issues.delete(n);
      }
      if (scope.parent) for (const i of w.issues.filter((x) => (w.parents?.[scope.parent] || []).includes(x.number))) issues.set(i.number, i);
      floor = scope.since ?? (setMode ? [...issues.values()].map((i) => i.created_at).filter(Boolean).sort()[0] ?? null : null);
      if (!setMode || issues.size) {
        take(w.comments.filter((c) => !floor || ms(c.updated_at) >= ms(floor)));
        vouch();
        if (!setMode) {
          for (const i of listed(DEFAULTS.objective_label)) issues.set(i.number, i);
          for (const n of new Set(comments.map(markerIssue).filter((x) => x !== null && !issues.has(x)))) {
            const i = w.issues.find((x) => x.number === n);
            if (i) issues.set(n, i);
          }
        }
        threadsLeft = new Set();
        const readThread = (n) => {
          take(w.comments.filter((c) => onIssue(c, n)));
          threadsLeft.delete(n);
          source.threadsWhole.add(n);
        };
        if (floor) {
          const begun = threadsToRead(issues, comments, { floor, mine: mine(), pushed: pushedBy(authors) });
          threadsLeft = new Set(begun);
          for (const n of begun) readThread(n);
          vouch();
        }
        // The PRs newest first, a page of 100 at a time, until a page ends older than the floor.
        let early = false;
        for (let at = 0; ; at += 100) {
          const page = w.pulls.slice(at, at + 100);
          pulls.push(...page);
          if (page.length < 100 || (early = pullsStopEarly(page, floor))) break;
        }
        source.pullsRead = true;
        if (early) {
          const want = olderPullsWanted(issues, pulls, comments, { floor, mine: mine(), pushed: pushedBy(authors), setMode });
          source.pullsUnread = new Set(want);
          const seen = new Set(pulls.map((p) => p.number));
          for (const n of want) {
            stop("pulls");
            for (const p of branch(n)) if (!seen.has(p.number)) pulls.push(p);
            source.pullsUnread.delete(n);
          }
        }
        if (floor) {
          for (const i of issues.values()) if (ms(i.created_at) >= ms(floor)) source.threadsWhole.add(i.number);
          const merged = mergedThreads(issues, pulls, comments, { scope, mine: mine(), threadsWhole: source.threadsWhole, pullsUnread: source.pullsUnread });
          for (const n of merged) threadsLeft.add(n);
          for (const n of merged) {
            stop("comments");
            readThread(n);
          }
          vouch();
        } else for (const n of issues.keys()) source.threadsWhole.add(n);
      }
    }
    source.comments = comments.length;
    const summaries = summariesOf(issues, comments, scope, { mine: mine(), pushed: pushedBy(authors), by, stages });
    const wanted = wantedArtifacts(issues, comments, { summaries, scope, mine: mine(), localOf });
    source.artifactsWanted = new Set(wanted);
    for (const n of wanted) {
      const recs = [];
      for (const a of [...(w.artifacts?.[`pendulum-usage-${n}`] ?? []), ...(w.artifacts?.[`pendulum-usage-${n}-review`] ?? [])].map(({ record, ...listed }) => ({ listed, record }))) {
        const { kind } = artifactVerdict(a.listed, { scope });
        if (kind === "invalid" || kind === "before") continue;
        if (kind === "foreign") {
          source.artifacts.foreign += 1;
          source.foreignIssues.add(n);
          continue;
        }
        source.artifacts.listed += 1;
        if (kind !== "download") {
          source.artifacts[kind === "expired" ? "expired" : "unreadable"] += 1;
          continue;
        }
        source.artifacts.downloaded += 1;
        const rec = usageRecordOf(a.listed, a.listed.workflow_run.id, recordFields(a.record ?? null));
        if (rec.noResult) source.artifacts.noResult += 1;
        recs.push(rec);
      }
      artifacts.set(n, recs);
      source.artifactsRead.add(n);
    }
    for (const n of oldCardsWanted(issues, comments, { mine: mine(), timelines })) {
      stop("timelines");
      if (w.timelineStatus?.[n]) continue;
      if (clockRenamed(w.timelines?.[n] ?? [])) renamed.add(n);
      timelines.add(n);
    }
  } catch (e) {
    if (!(e instanceof BudgetStop)) throw e;
    source.stopped = e.what;
  }
  if (source.stopped) {
    for (const l of unread()) authors.set(l, "unchecked");
    source.cut = cutOf(comments, { reading: null, floor, threadsLeft, issues });
  }
  if (arms.length) for (const n of [...issues.keys()]) if (!armCounted(arms, n)) issues.delete(n);
  const summaries = summariesOf(issues, comments, scope, { mine: mine(), pushed: pushedBy(authors), by, stages });
  for (const n of issues.keys()) localOf(n);
  source.localRecords = [...local.values()].reduce((s, m) => s + m.size, 0);
  source.calls = new Budget(maxCalls);
  return { repo, scope, appId: taken.app, self: [...new Set((self || []).map(loginKey))], authors, issues, pulls, comments, artifacts, summaries, local, renamed, timelines, ...(arms.length ? { arms, started } : {}), source };
}

/**
 * `pendulum report --json` with the command line `args` over world `w`, as its command builds it (local.mjs
 * reportCommand) with `login` the token's own: {json, read}, `read` what readOf hands buildReport. `now`: the report's
 * time (ms); the other options are readOf's.
 */
export async function reportOf(w, args, { repo, login, now, app = null, appRead = null, checkout = null, stopBefore = null }) {
  const f = parseArgs(["report", "--repo", repo.full, "--json", ...args]).flags;
  const by = f.by ? [f.by] : [];
  setSelf(login);
  try {
    const read = await readOf(w, reportScope(f, now), { repo, app: appRead ? null : (f.app ?? app), appRead, login, self: f.self ?? [], by, stages: !!f.rates, checkout, maxCalls: f["max-calls"] ?? DEFAULT_MAX_CALLS, stopBefore });
    return { json: JSON.parse(JSON.stringify(buildReport(read, { by, rates: f.rates ? reportModels(f.rates) : null, now: new Date(now).toISOString() }))), read };
  } finally {
    setSelf(null);
  }
}

/** report.mjs vetArms over the world's timelines: who last applied each vetted label (#545), vouched for as the choice labels are. */
async function vetArms(w, arms, { repo, issues, started, renamed, timelines, permissions, forbidden, readPermission, mine }) {
  const permission = async (_r, login) => {
    const key = loginKey(login);
    if (!permissions.has(key)) readPermission(key);
    return permissions.get(key);
  };
  for (const n of [...new Set(arms.flatMap((a) => a.listed))].sort((a, b) => a - b)) {
    const events = w.timelines?.[n] ?? [];
    if (clockRenamed(events)) renamed.add(n);
    timelines.add(n);
    const start = renamed.has(n) ? null : labelTime(issues.get(n), events, DEFAULTS.objective_label, null, { mine });
    if (start) started.set(n, start);
    for (const arm of arms.filter((a) => a.listed.includes(n))) {
      const last = latestLabeled(events, arm.label);
      const refused = await labelsVouched(repo, n, [arm.label], {}, { labelers: async () => ({ [arm.label]: last }), permission });
      arm[armVerdict(refused, last, forbidden)].push(n);
    }
  }
}
