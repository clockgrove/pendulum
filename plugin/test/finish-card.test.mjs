import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { stepsMarker, stepsRecord } from "../scripts/lib/objective-time.mjs";
import { join } from "node:path";
import { doneLines, setSelf, setVerified, setWriters } from "../scripts/lib/logic.mjs";
import { doneWrite, FINISH_RETRY_MS, centsOf, finishCardBody, changesByBranch, lateThreadPrs, lateThreadSteps, finishData, finishMarker, labelTime, readSummary as readClockSummary, summaryMarker, SUMMARY_MAX, recordSteps, renderFinishCard } from "../scripts/lib/finish-card.mjs";
import { localPendulumActions } from "../../bench/lib/objective.mjs";
import { drive } from "../scripts/lib/steps.mjs";
import { repoOf } from "../scripts/lib/github.mjs";
import { closedPrNeedsStop, doneSteps } from "../scripts/dispatch.mjs";
import { cardSteps, refusal as refused, stepNames, written } from "./fixtures/finish-steps.mjs";
import { refusedMarker } from "../scripts/lib/stop.mjs";


// The run the approved mock-up was made from (clockgrove/pendulum-scratch #3 and PR #4), as GitHub answered for it.
const real = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "finish-scratch-3.json"), "utf8"));
const SELF = "clockgrove-pendulum[bot]";
const bot = { login: SELF, type: "Bot" };
const pulls = (over = {}) => [{ pr: real.pr, timeline: real.prTimeline, reviews: real.reviews, reviewComments: real.reviewComments, ...over }];
// Each usage record as objectiveRecords returns it, with its artifact's name: the stage whose progress comment it names.
const tagged = (records, comments = real.comments) =>
  records.map((r) => {
    if (r.artifact) return r;
    const stage = comments.map((c) => new RegExp(`^<!-- pendulum:3:progress:(work|review):${r.progressRun} -->`).exec(c.body || "")?.[1]).find(Boolean);
    return stage ? { ...r, artifact: stage === "review" ? "pendulum-usage-3-review" : "pendulum-usage-3" } : r;
  });
const data = (over = {}) => {
  const args = { repo: "clockgrove/pendulum-scratch", issue: real.issue, timeline: real.timeline, comments: real.comments, pulls: pulls(), checks: real.checks, records: real.records, ...over };
  return finishData({ ...args, records: tagged(args.records, args.comments) });
};
const withSelf = (fn) => {
  setSelf(SELF);
  try {
    return fn();
  } finally {
    setSelf(null);
  }
};

test("finish card: creating a draft does not start the clock; removing Draft does", () =>
  withSelf(() => {
    const label = real.timeline.find((e) => e.event === "labeled" && e.label?.name === "pendulum:objective");
    const filed = { ...label, created_at: new Date(Date.parse(label.created_at) - 3_600_000).toISOString() };
    const draft = { ...filed, label: { name: "pendulum:draft" } };
    const start = { ...draft, event: "unlabeled", created_at: label.created_at, actor: { login: "maintainer", type: "User" } };
    for (const creation of [[filed, draft], [draft, filed]]) {
      assert.equal(labelTime(real.issue, creation), null);
      const timeline = [...creation, start, ...real.timeline.filter((e) => e !== label)];
      const d = data({ timeline });
      assert.equal(d.started, label.created_at);
      assert.equal(d.labelled, label.created_at);
      assert.equal(d.labeller, "maintainer");
      assert.match(renderFinishCard(d), /\*\*maintainer\*\* removed the Draft label to start it\./);
      assert.match(renderFinishCard(d), /removed `pendulum:draft`: the clock starts/);
    }
  }));

test("finish card: filing labels and issue type can arrive separately before activation", () =>
  withSelf(() => {
    const label = real.timeline.find((e) => e.event === "labeled" && e.label?.name === "pendulum:objective");
    const filed = { ...label, created_at: "2026-11-17T02:23:43Z" };
    const type = { event: "issue_type_added", actor: filed.actor, created_at: "2026-11-17T02:23:44Z" };
    const draft = { ...filed, id: 36626454197, label: { name: "pendulum:draft" }, created_at: "2026-11-17T02:23:46Z" };
    const issue = real.issue;
    const priority = { ...filed, id: 36626454190, label: { name: "P1" }, created_at: draft.created_at };
    const release = { ...draft, id: 36626454999, event: "unlabeled", created_at: "2026-11-17T02:23:50Z" };
    const filing = [filed, type, priority, draft];
    assert.equal(labelTime(issue, filing), null);
    const d = data({ timeline: [...filing, release, ...real.timeline.filter((e) => e !== label)] });
    assert.deepEqual([d.started, d.time.wallMs, d.time.parts.draft, d.holds], [release.created_at, Date.parse(d.merged) - Date.parse(release.created_at), 0, []]);
    assert.equal(labelTime(issue, [draft, { ...filed, created_at: draft.created_at }, release]), release.created_at);
    assert.equal(labelTime(issue, [filed, { ...draft, actor: { ...filed.actor, id: 1, login: "another-writer" } }, release]), filed.created_at);
    // Links made while filing are part of it. Pendulum's own label says the clock was already running.
    const links = ["parent_issue_added", "blocked_by_added"].map((event) => ({ ...type, event }));
    assert.equal(labelTime(issue, [filed, ...links, draft, release]), release.created_at);
    for (const name of ["pendulum:running", "pendulum:queued"]) {
      assert.equal(labelTime(issue, [filed, { ...priority, label: { name } }, draft, release]), filed.created_at);
    }
  }));
// A stage's spend line (logic.mjs spendMarker), as a local or cloud sandbox stage writes it into its progress comment.
const spendLine = (v) => `<!-- pendulum:spend ${JSON.stringify(v)} -->`;
const withSpend = (lines, comments = real.comments) =>
  comments.map((c) => {
    const key = /^<!-- pendulum:3:progress:(work|review):/.exec(c.body)?.[1];
    return key && lines[key] ? { ...c, body: `${c.body}\n${spendLine(lines[key])}` } : c;
  });
const comment = (id, created, body, updated = created) => ({ id, user: bot, created_at: created, updated_at: updated, body });

test("finish clocks skip a trusted refusal and show unknown without a recorded Draft release", () =>
  withSelf(() => {
    const label = real.timeline.find((e) => e.event === "labeled" && e.label?.name === "pendulum:objective");
    const filed = { ...label, created_at: new Date(Date.parse(label.created_at) - 3_600_000).toISOString() };
    const draft = { ...filed, label: { name: "pendulum:draft" } };
    const rejected = { ...draft, id: 901, event: "unlabeled", created_at: new Date(Date.parse(label.created_at) - 600_000).toISOString(), actor: { login: "triager", type: "User" } };
    const accepted = { ...rejected, id: 902, created_at: label.created_at, actor: { login: "maintainer", type: "User" } };
    const refusal = comment(903, rejected.created_at, refusedMarker(real.issue.number, { id: rejected.id, at: rejected.created_at }));
    const after = real.timeline.filter((e) => e !== label);
    const timeline = [filed, draft, rejected, { ...draft, created_at: rejected.created_at }, accepted, ...after];
    const good = data({ timeline, comments: [...real.comments, refusal] });
    assert.deepEqual([good.started, good.labelled, good.labeller], [label.created_at, label.created_at, "maintainer"]);
    const running = after.find((e) => e.event === "labeled" && e.label?.name === "pendulum:running");
    assert.equal(labelTime(real.issue, timeline, "pendulum:objective", new Date(Date.parse(accepted.created_at) + 1000).toISOString(), { comments: [refusal] }), running.created_at, "a previous Draft activation does not shadow a Running start in a new window");

    const missing = data({ timeline: [filed, draft, ...after] });
    const md = finishCardBody(missing);
    const summary = readClockSummary(md, real.issue.number);
    assert.deepEqual([summary.wallMs, summary.labelledWallMs, summary.labelled], [null, null, null]);
    assert.match(md, /wall clock is not known because its activation was not recorded/);
  }));

test("finish card: the merged run, every figure from the run's own records (scratch #3, the approved mock-up's run)", () => {
  const d = withSelf(() => data());
  // The clock is the label; each stage is its progress comment; its dollars its usage record (progressRun).
  assert.equal(d.started, "2026-11-17T02:23:42Z");
  assert.equal(d.merged, "2026-11-17T02:27:36Z");
  assert.deepEqual(d.stages.map((s) => [s.kind, s.start, s.end, s.model, s.usd, s.unknown]), [
    ["build", "2026-11-17T02:24:34Z", "2026-11-17T02:25:55Z", "claude-opus-5-5", 0.35637, 0],
    ["review", "2026-11-17T02:26:20Z", "2026-11-17T02:26:55Z", "claude-fable-5-2", 0.163442, 0],
  ]);
  assert.deepEqual(d.queue, [{ start: "2026-11-17T02:26:52Z", end: "2026-11-17T02:27:36Z", merged: true }], "the queue's own removal at the merge is the merge, not a drop");
  // Only the checks that completed by the merge gated it: Pendulum's own runs on the merge commit after it do not count.
  assert.deepEqual(d.checks, { passed: 1, failed: 0, required: false });
  assert.deepEqual([d.commits, d.additions, d.deletions, d.files], [2, 20, 1, 3]);
  assert.equal(d.reviews.findings, 0, "the reviewer's placeholder is no finding");
  assert.deepEqual([d.planned, d.author, d.labeller], [true, "kirkmarple-clockgrove", "kirkmarple-clockgrove"]);

  const md = renderFinishCard(d);
  // Text only (#589): the headline block first, no image, no badge, no centred heading.
  assert.ok(md.startsWith("### ✅ Merged in 3 min 54 s · $0.52\nIssue #3 → PR #4 · merged through your merge queue at 2:27:36 AM UTC · billing not recorded\n\n"), md.slice(0, 200));
  assert.doesNotMatch(md, /<img|<h\d|shields\.io|^#{1,2} /m, "no image, no badge, no h1 or h2");
  assert.doesNotMatch(md, /human/i, "no human-action figure: the scorer's count is not computed at merge time");
  assert.match(md, /^You wrote the issue and added the label\. Pendulum planned the work, opened PR #4 \(\*\*2 commits, \+20 −1 across 3 files\*\*\), got \*\*1 CI check\*\* green, had the change reviewed \(no findings\), and it merged through your merge queue\.$/m);
  assert.match(md, /\*\*Timeline\*\* \(UTC\)\n\n```mermaid\n%%\{init: \{"theme":"base"[^\n]*\}%%\ngantt\n/);
  assert.match(md, /section Build\n {4}1m 21s :active, 2026-11-17T02:24:34, 2026-11-17T02:25:55\n {4}section Review\n {4}35s :active, 2026-11-17T02:26:20, 2026-11-17T02:26:55\n {4}section Queue\n {4}44s :active, 2026-11-17T02:26:52, 2026-11-17T02:27:36\n```/);
  // Each moment in one row (the queue's 3 s beside the review are the review's), so the rows add up to the Total.
  assert.match(md, /\| Time \| Stage \| Took \| Cost \|\n\| :-- \| :-- \| --: \| --: \|\n\| 2:24:34 AM \| Plan \+ build · Opus 5\.5 \| 1 min 21 s \| \$0\.36 \|\n\| 2:26:20 AM \| Review · Fable 5\.2 \| 35 s \| \$0\.16 \|\n\| 2:26:52 AM \| Merge queue · your CI \| 41 s \| — \|\n\| \| No stage running, no wait recorded \| 1 min 17 s \| — \|\n\| \| \*\*Total\*\* \| \*\*3 min 54 s\*\* \| \*\*\$0\.52\*\* \|/);
  // A plain run: no breakdown, so no cost chart; the notes line says what the figures leave out.
  assert.doesNotMatch(md, /xychart|pie showData/);
  assert.match(md, /^CI minutes are not included\.$/m);
  // No billing recorded: Run details says so rather than call it billed or API-equivalent.
  assert.match(md, /<details><summary>Run details<\/summary>\n\n- \*\*Cost basis:\*\* Pendulum did not record how these dollars were billed\.\n/);
  assert.match(md, /\*\*Run log\*\* \(UTC\)\n- 2:23:42 AM labelled `pendulum:objective`: the clock starts\n- 2:24:34 AM plan \+ build stage started \(claude-opus-5-5\)\n/);
  assert.match(md, /- 2:27:36 AM merged PR #4 with 1 CI check green\n\n<\/details>$/);

  // Someone else filed the issue: each is named, and a PR Pendulum did not open is described, not claimed.
  const other = renderFinishCard(withSelf(() => data({ issue: { ...real.issue, user: { login: "filer" } }, pulls: pulls({ pr: { ...real.pr, user: { login: "someone" } } }) })));
  assert.match(other, /^\*\*filer\*\* wrote the issue and \*\*kirkmarple-clockgrove\*\* added the label\. Pendulum planned the work, got \*\*1 CI check\*\* green, had the change reviewed \(no findings\), and it merged through your merge queue\. PR #4 has \*\*2 commits, \+20 −1 across 3 files\*\*\.$/m);
  // A model id that is not one is not printed.
  const odd = withSelf(() => data({ comments: real.comments.map((c) => ({ ...c, body: c.body.replace('"model":"claude-opus-5-5"', '"model":"<img src=x>"') })), records: real.records.map((r) => ({ ...r, model: "<b>" })) }));
  assert.equal(odd.stages[0].model, null);
});

test("finish card: a stranger's paste of Pendulum's markers counts nothing", () => {
  const forged = real.comments.map((c) => ({ ...c, user: { login: "stranger", type: "User" }, author_association: "NONE" }));
  const d = withSelf(() => data({ comments: forged }));
  assert.deepEqual(d.stages, [], "a stranger's comment carrying a progress marker is no stage");
  assert.equal(d.planned, false);
  assert.equal(d.sandbox, null);
});

test("finish card: Pendulum is its own login here or its App by id, never another bot, a hand-applied label or a forged mark; another route's stage is a run of unknown cost; none found is unknown, never $0", async () => {
  const { pendulumOwn } = await import("../scripts/lib/finish-card.mjs");
  const APP = { id: 5778155, slug: "clockgrove-pendulum" };
  const own = pendulumOwn(APP.id);
  setSelf("dev");
  try {
    assert.ok(own({ user: { login: "dev" } }), "the login this process writes as");
    assert.ok(own({ user: bot, performed_via_github_app: APP }), "Pendulum's App, matched by id");
    assert.ok(!own({ user: bot }), "the App's login without GitHub's app record is not proof");
    assert.ok(!own({ user: { login: "github-actions[bot]", type: "Bot" }, performed_via_github_app: { id: 15368, slug: "github-actions" } }), "github-actions[bot] is not Pendulum");
    assert.ok(!own({ user: { login: "other-app[bot]", type: "Bot" }, performed_via_github_app: { id: 99, slug: "other-app" } }), "nor is any other App");
    assert.ok(!pendulumOwn(null)({ user: bot, performed_via_github_app: APP }), "no App id named: only the login here");
  } finally {
    setSelf(null);
  }
  // A route switch: the Action posts (its App), the review ran on a local loop under a person's login who can push, and
  // a maintainer re-applied pendulum:running by hand and pasted a local-route mark. Nothing of that is Pendulum's: the
  // local stage shows, as a run of unknown cost, never its dollars, and the total says "+ unknown".
  setWriters("clockgrove/pendulum-scratch", ["dev", "kirkmarple-clockgrove"]);
  try {
    const timeline = [...real.timeline, { id: 501, event: "labeled", label: { name: "pendulum:local" }, actor: { login: "kirkmarple-clockgrove", type: "User" }, created_at: "2026-11-17T02:26:00Z" }, { id: 502, event: "labeled", label: { name: "pendulum:running" }, actor: { login: "kirkmarple-clockgrove", type: "User" }, created_at: "2026-11-17T02:26:10Z" }, { id: 503, event: "labeled", label: { name: "pendulum:running" }, actor: { login: "github-actions[bot]", type: "Bot" }, created_at: "2026-11-17T02:26:11Z" }];
    const comments = withSpend({ review: { usd: 0.163442 } }).map((c) => (c.body.startsWith("<!-- pendulum:3:progress:review:") ? { ...c, user: { login: "dev", type: "User" } } : c));
    comments.push({ id: 600, user: { login: "kirkmarple-clockgrove", type: "User" }, created_at: "2026-11-17T02:26:12Z", body: "<!-- pendulum:3:local-route:501 -->\nmarked" });
    const d = withSelf(() => data({ timeline, comments }));
    assert.deepEqual(d.stages.map((s) => [s.kind, s.usd, s.unknown, s.model]), [["build", 0.35637, 0, "claude-opus-5-5"], ["review", null, 1, null]]);
    const md = renderFinishCard(d);
    assert.match(md, /^### ✅ Merged in 3 min 54 s · \$0\.36 \+ unknown$/m);
    assert.match(md, /\| 2:26:20 AM \| Review \| 35 s \| unknown \|/, "the stage shows, its dollars never");
    assert.match(md, /\*\*\$0\.36 \+ unknown\*\*/);
    assert.doesNotMatch(md, /0\.16/, "the other login's spend line is not read");
    // Another route's vendor comment: one more run of unknown cost, never its figure.
    const vendor = { id: 601, user: { login: "dev", type: "User" }, created_at: "2026-11-17T02:26:30Z", body: `<!-- pendulum:3:vendor:review:x -->\nx\n${spendLine({ usd: 9, vendorUsd: 9 })}` };
    const v = withSelf(() => data({ timeline, comments: [...comments, vendor] }));
    assert.deepEqual(v.sandbox, { usd: 0, unknown: 1 });
    assert.doesNotMatch(renderFinishCard(v), /\$9/);
    // Their plan, review or finish markers count for nothing.
    const plan = { id: 602, user: { login: "dev", type: "User" }, created_at: "2026-11-17T02:24:00Z", body: "<!-- pendulum:3:plan -->\nPlan" };
    const noPlan = real.comments.filter((c) => !c.body.startsWith("<!-- pendulum:3:plan"));
    assert.equal(withSelf(() => data({ comments: [...noPlan, plan] })).planned, false);
  } finally {
    setWriters("clockgrove/pendulum-scratch", []);
  }
  // No stage found at all: the cost is unknown, never $0.00.
  const none = withSelf(() => finishData({ repo: "clockgrove/pendulum-scratch", issue: real.issue, timeline: real.timeline, comments: real.comments, pulls: pulls(), checks: real.checks, records: tagged(real.records), mine: () => false, pushed: () => false }));
  assert.deepEqual(none.stages, []);
  const md = renderFinishCard(none);
  assert.match(md, /^### ✅ Merged in 3 min 54 s · unknown$/m);
  assert.doesNotMatch(md, /\$0\.00/);
  assert.match(md, /\| — \| Pendulum's stages, no record found \| — \| unknown \|/);
  assert.match(md, /- \*\*Unknown cost:\*\* 1 AI run had a record Pendulum could not read or attribute\. It is counted as unknown, never as \$0\./);
});

test("finish card: a Copilot stage with a spend line takes its model from its usage record, its dollars from the line (#539)", () => {
  // Copilot's default model: its harness line and progress line name none; the run's record names it.
  const copilot = withSpend({ work: { usd: 0.4 }, review: { usd: 0.2 } }).map((c) => ({ ...c, body: c.body.replace(/^<!-- pendulum:harness \{[^\n]*\} -->$/m, '<!-- pendulum:harness {"harness":"copilot","model":null,"models":{"worker":null,"subagent":null,"reviewer":null},"labels":[]} -->').replace("harness claude (claude-opus-5-5) attempt 1", "harness copilot attempt 1") }));
  const records = real.records.map((r) => ({ ...r, harness: "copilot", model: "claude-sonnet-5.5" }));
  const d = withSelf(() => data({ comments: copilot, records }));
  assert.deepEqual(d.stages.map((s) => [s.kind, s.model, s.usd, s.unknown]), [["build", "claude-sonnet-5.5", 0.4, 0], ["review", "claude-sonnet-5.5", 0.2, 0]]);
  const md = renderFinishCard(d);
  assert.match(md, /\| 2:24:34 AM \| Plan \+ build · Sonnet 5\.5 \| 1 min 21 s \| \$0\.40 \|\n\| 2:26:20 AM \| Review · Sonnet 5\.5 \| 35 s \| \$0\.20 \|/);
  // A Claude stage with a spend line: its harness line's model, as before, whatever its record says.
  const claude = withSelf(() => data({ comments: withSpend({ work: { usd: 0.4 }, review: { usd: 0.2 } }), records: real.records.map((r) => ({ ...r, model: "claude-sonnet-5.5" })) }));
  assert.deepEqual(claude.stages.map((s) => [s.kind, s.model, s.usd]), [["build", "claude-opus-5-5", 0.4], ["review", "claude-fable-5-2", 0.2]]);
});

test("finish card: a run with unreported spend shows it as unknown, never as a number, and draws no cost chart", () => {
  // The work stage was killed before its harness reported (a run of unknown cost, $0 known); the review reported $0.10.
  const comments = withSpend({ work: { usd: 0, usdUnknown: 1, usdUnknownWhy: ["unreported"] }, review: { usd: 0.1 } });
  const part = withSelf(() => data({ comments, records: [] }));
  assert.deepEqual(part.stages.map((s) => [s.usd, s.unknown]), [[null, 1], [0.1, 0]]);
  const md = renderFinishCard(part);
  assert.match(md, /^### ✅ Merged in 3 min 54 s · \$0\.10 \+ unknown\nIssue #3 → PR #4 · merged through your merge queue at 2:27:36 AM UTC · billing not recorded · plus 1 AI run of unknown cost$/m);
  assert.match(md, /\| 2:24:34 AM \| Plan \+ build · Opus 5\.5 \| 1 min 21 s \| unknown \|/);
  assert.match(md, /\| \| \*\*Total\*\* \| \*\*3 min 54 s\*\* \| \*\*\$0\.10 \+ unknown\*\* \|/);
  assert.match(md, /- \*\*Unknown cost:\*\* 1 AI run ended \(or was still running\) before it reported its cost\. It is counted as unknown, never as \$0\./);
  assert.doesNotMatch(md, /xychart|pie showData/, "no chart of a total that is not known");

  // No record at all for either stage (artifacts expired or unreadable): every figure is unknown.
  const none = renderFinishCard(withSelf(() => data({ records: [] })));
  assert.match(none, /^### ✅ Merged in 3 min 54 s · unknown$/m);
  assert.doesNotMatch(none.split("<details>")[0], /\$\d/, "no dollar figure anywhere above the run log");
});

test("finish card: a record of a stage that ran no harness pass is a known $0, not unknown (S4)", () => {
  const records = [{ ...real.records[0], usd: null, runs: 0, noRun: true }, real.records[1]];
  const d = withSelf(() => data({ records }));
  assert.deepEqual(d.stages.map((s) => [s.usd, s.unknown]), [[0, 0], [0.163442, 0]]);
  assert.match(renderFinishCard(d), /^### ✅ Merged in 3 min 54 s · \$0\.16$/m);
});

test("finish card: what the dollars are comes from #508's usdByBilling, on records, spend lines and vendor comments; billing not recorded is no billing (B4)", () => {
  const records = real.records.map((r) => ({ ...r, usdByBilling: { subscription: r.usd } }));
  const md = renderFinishCard(withSelf(() => data({ records })));
  // What the dollars are, said once on the headline's second line; each cell is its cents alone.
  assert.match(md, /^### ✅ Merged in 3 min 54 s · \$0\.52\nIssue #3 → PR #4 · merged through your merge queue at 2:27:36 AM UTC · on your subscription; the dollars are what the API would charge$/m);
  assert.match(md, /\| 2:24:34 AM \| Plan \+ build · Opus 5\.5 \| 1 min 21 s \| \$0\.36 \|/);
  assert.match(md, /- \*\*Cost basis:\*\* This usage ran on your subscription, which is not billed per token: its dollars are what the same tokens would cost at the API's list prices\./);

  // The same from local stages' spend lines; billed API spend is named as billed.
  const local = renderFinishCard(withSelf(() => data({ comments: withSpend({ work: { usd: 0.35637, usdByBilling: { subscription: 0.35637 } }, review: { usd: 0.163442, usdByBilling: { subscription: 0.163442 } } }), records: [] })));
  assert.match(local, / · on your subscription; the dollars are what the API would charge$/m);
  const api = renderFinishCard(withSelf(() => data({ records: real.records.map((r) => ({ ...r, usdByBilling: { api: r.usd } })) })));
  assert.match(api, / · billed to your API key$/m);
  assert.match(api, /These dollars are billed to your API key, Vercel AI Gateway key or OpenRouter key\./);
  // A mix: the second line splits the total by kind.
  const mixed = renderFinishCard(withSelf(() => data({ records: [{ ...real.records[0], usdByBilling: { api: 0.35637 } }, { ...real.records[1], usdByBilling: { subscription: 0.163442 } }] })));
  assert.match(mixed, / · \$0\.52: \$0\.36 billed to your API key, \$0\.16 on your subscription \(what the API would charge\)$/m);
  assert.match(mixed, /\| 2:24:34 AM \| Plan \+ build · Opus 5\.5 \| 1 min 21 s \| \$0\.36 \|\n\| 2:26:20 AM \| Review · Fable 5\.2 \| 35 s \| \$0\.16 \|/);
  // Copilot AI credits are billed to the seat: named, never API-equivalent.
  const credits = renderFinishCard(withSelf(() => data({ records: real.records.map((r) => ({ ...r, usdByBilling: { credits: r.usd } })) })));
  assert.match(credits, / · Copilot AI credits, billed to your seat$/m);
  assert.doesNotMatch(credits, /API-equivalent/);
  // #508's `unknown`: billing not recorded. It is no kind of billing: no API-equivalent words.
  const unrecorded = renderFinishCard(withSelf(() => data({ records: real.records.map((r) => ({ ...r, usdByBilling: { unknown: r.usd } })) })));
  assert.match(unrecorded, / · billing not recorded$/m);
  assert.match(unrecorded, /Pendulum did not record how these dollars were billed\./);
  assert.doesNotMatch(unrecorded, /API-equivalent/);
  const half = renderFinishCard(withSelf(() => data({ records: [{ ...real.records[0], usdByBilling: { subscription: 0.35637 } }, { ...real.records[1], usdByBilling: { unknown: 0.163442 } }] })));
  assert.match(half, / · \$0\.52: \$0\.36 on your subscription \(what the API would charge\), \$0\.16 billing not recorded$/m);
  assert.match(half, /- \*\*Cost basis:\*\* This usage ran on your subscription, which is not billed per token: its dollars are what the same tokens would cost at the API's list prices\. Pendulum did not record how these dollars were billed\./);
});

test("finish card: the rows' and the chart's cents add up to the total's", () => {
  assert.deepEqual(centsOf([0.334, 0.333, 0.333]), [34, 33, 33]);
  assert.deepEqual(centsOf([0.004, 0.996, null]), [0, 100, null]);
  const records = [{ ...real.records[0], usd: 0.004 }, { ...real.records[1], usd: 0.996 }];
  const md = renderFinishCard(withSelf(() => data({ records })));
  // A row under a cent above zero reads "<$0.01", never "$0.00"; the rows still add up to the total.
  assert.match(md, /\| 2:24:34 AM \| Plan \+ build · Opus 5\.5 \| 1 min 21 s \| <\$0\.01 \|\n\| 2:26:20 AM \| Review · Fable 5\.2 \| 35 s \| \$1\.00 \|/);
  assert.match(md, /\*\*\$1\.00\*\*/);
  assert.doesNotMatch(md, /xychart/, "a plain run: no breakdown, no chart");
});

test("finish card: an Actions stage's dollars come from its usage artifact, its own run's on this repository's code only; a token that may not read artifacts, or a failed download, reads no record", async () => {
  const run = (id, head = 1) => ({ id, repository_id: 1, head_repository_id: head });
  // The stage's own run's, an expired one, another run's, a fork's run under the same name, and one naming no repository.
  const listing = (name) => ({ total_count: 5, artifacts: [{ id: name.length, name, expired: false, workflow_run: run(44) }, { id: 9, name, expired: true, workflow_run: run(44) }, { id: 10, name, expired: false, workflow_run: run(46) }, { id: 11, name, expired: false, workflow_run: run(44, 2) }, { id: 12, name, expired: false, workflow_run: { id: 44 } }] });
  /** objectiveRecords' steps for #3: each listing answered by `list(name)`, each download by `download(artifact)` (a refusal is thrown in). */
  const read = async (want, { list = listing, download = () => ({ usd: 1 }) } = {}) => {
    const steps = [];
    const records = await drive(recordSteps(3, want), (s) => {
      steps.push(s.read === "artifacts" ? s.name : s.artifact.id);
      const a = s.read === "artifacts" ? list(s.name) : download(s.artifact);
      if (a instanceof Error) throw a;
      return a;
    });
    return { records, steps };
  };
  const want = [{ stage: "work", key: "44" }, { stage: "review", key: "44-2" }];
  const all = await read(want);
  assert.deepEqual(all.steps, ["pendulum-usage-3", 16, "pendulum-usage-3-review", 23], "each stage's listing, then only the stage's own run's: never an expired one, another run's, a fork's or one naming no repository");
  assert.deepEqual(all.records.map((r) => r.artifact), ["pendulum-usage-3", "pendulum-usage-3-review"], "each record names its artifact");
  assert.deepEqual(await read([]), { records: [], steps: [] }, "no stage without a spend line: nothing is listed");
  assert.deepEqual(await read([want[1]]).then((r) => r.steps), ["pendulum-usage-3-review", 23], "only the stage asked for");
  const some = await read(want, { download: (a) => (a.name.endsWith("-review") ? refused(502) : {}) });
  assert.deepEqual(some.records.map((r) => r.artifact), ["pendulum-usage-3"], "a failed download is no record; the card goes on");
  // A token that may not read artifacts (403, 404) reads none; any other failure throws, for a later tick to read again.
  for (const status of [403, 404]) assert.deepEqual(await read(want, { list: () => refused(status) }), { records: [], steps: ["pendulum-usage-3", "pendulum-usage-3-review"] });
  await assert.rejects(read(want, { list: () => refused(502) }), (e) => e.status === 502);
});

// Closed Objectives as the Done pass reads them: #3 merged (scratch #3's run, its stages' spend lines in their progress
// comments), #7 Blocked with a PR a person merged, #8 closed with its PR still open.
const NOW = new Date(Date.parse(real.issue.closed_at) + 3600_000);
const closedIssue = (number, labels = ["pendulum:objective", "pendulum:in-review"]) => ({ number, state: "closed", state_reason: "completed", closed_at: real.issue.closed_at, labels: labels.map((name) => ({ name })), body: "", user: { login: "kirkmarple-clockgrove", type: "User" } });
const whole = (pr) => ({ pr: { ...pr, user: bot, head: { sha: "c".repeat(40), ref: "x" }, commits: 1, additions: 2, deletions: 0, changed_files: 1 }, timeline: [], reviews: [], reviewComments: [] });
const pr70 = { number: 70, merged_at: "2026-11-17T02:27:36Z", created_at: "2026-11-17T02:20:00Z" };
const pr80 = { number: 80, state: "open", draft: false, merged_at: null, created_at: "2026-11-17T02:20:00Z" };
/** #3's world (cardSteps): its PR #4, its comments with the stages' spend lines and `extra`. */
const world3 = (extra = [], more = {}) => ({ branch: [{ ...real.pr, user: bot }], comments: [...withSpend({ work: { usd: 0.35637 }, review: { usd: 0.163442 } }), ...extra], timeline: real.timeline, pulls: { 4: { pr: { ...real.pr, user: bot }, timeline: real.prTimeline, reviews: real.reviews, reviewComments: real.reviewComments } }, checks: real.checks, ...more });
const asSelf = async (fn) => {
  setSelf(SELF);
  try {
    return await fn();
  } finally {
    setSelf(null);
  }
};
const card3 = (w, o) => asSelf(() => cardSteps(closedIssue(3), w, o));

test("a posted merge supplies the next finish card's local check comparison", async () => {
  const checkDir = mkdtempSync(join(tmpdir(), "checks-"));
  const post = async (number, seconds) => {
    const start = Date.parse(pr70.created_at) + number * 60_000;
    const end = start + seconds * 1000;
    const pr = { ...pr70, merged_at: new Date(end).toISOString() };
    const machine = { system: "linux", arch: "x64", threads: 4 };
    const steps = stepsMarker(stepsRecord([], [{ command: "verify", kind: "full", machine, start, end, ok: true, cpuSeconds: 2 * seconds, peak: "exact", peakBytes: 8 * seconds * 1024 ** 2 }]));
    const comments = [comment(number, new Date(start).toISOString(), `<!-- pendulum:${number}:progress:work:1 -->\n${steps}`, pr.merged_at)];
    const w = { branch: [pr], pulls: { 70: whole(pr) }, comments };
    return written((await asSelf(() => cardSteps(closedIssue(number), w, { checkDir, prBody: false }))).steps);
  };
  await post(7, 1);
  const body = await post(8, 4);
  const line = body.split("\n").find((s) => s.startsWith("- `verify` "));
  assert.deepEqual(line?.match(/[+-]?\d+/g)?.map(Number), [4, 3, 8, 6, 32, 24, 7]);
  const { runs } = JSON.parse(readFileSync(join(checkDir, "check-costs.json"), "utf8"));
  assert.deepEqual(runs.map((r) => [r.issue, r.wallMs]), [[8, 4000]]);
});

test("finish card: the Done pass's card for each closed Objective Pendulum ran, merged or not (#589): the PR body first, then the card; a later write posts none", async () => {
  const three = await card3(world3());
  assert.equal(three.result, "posted");
  assert.deepEqual(stepNames(three.steps), ["branch", "comments", "timeline", "pull", "checks", "required", "threads", "comments", "pr", "pr-body", "post"], "every stage has a spend line: no usage record is read; the PR body first, then the card");
  assert.match(written(three.steps), /\n### ✅ Merged in 3 min 54 s · \$0\.52\n/, "its dollars from the stages' spend lines");
  assert.ok(three.steps.find((s) => s.write === "pr-body").body.startsWith("<!-- pendulum:3:finish-pr -->\n### ✅ Merged"));
  // Under a person's login (prBody false), no finish block on the PR.
  assert.ok(!stepNames((await card3(world3(), { prBody: false })).steps).includes("pr-body"));
  // A PR body write refused: the card is still written; a passing failure throws, for a later tick.
  assert.equal((await card3(world3([], { fail: { "pr-body": refused(422) } }))).result, "posted");
  await assert.rejects(card3(world3([], { fail: { "pr-body": refused(502) } })), (e) => e.status === 502);
  // The required checks unreadable: every check counts; a passing failure throws.
  assert.equal((await card3(world3([], { fail: { required: refused(403) } }))).result, "posted");
  await assert.rejects(card3(world3([], { fail: { required: refused(503) } })), (e) => e.status === 503);
  // #7's PR merged (a person merged it while it was Blocked): a merged card. #8 closed with its PR open: closed, not merged.
  const seven = await asSelf(() => cardSteps(closedIssue(7, ["pendulum:objective", "pendulum:blocked"]), { branch: [pr70], pulls: { 70: whole(pr70) } }));
  assert.match(written(seven.steps), /\n### ✅ Merged /);
  const eight = await asSelf(() => cardSteps(closedIssue(8), { branch: [pr80], pulls: { 80: whole(pr80) } }));
  assert.deepEqual(stepNames(eight.steps), ["branch", "comments", "timeline", "pull", "comments", "post"], "no finish block on a PR that did not merge");
  assert.match(written(eight.steps), /\n<!-- pendulum:8:finish-end \{"end":"closed","at":"[^"]+"\} -->\n### ⏹️ Closed without merging after 7 min 39 s · unknown\nIssue #8 · PR #80 still open · closed at 2:27:39 AM UTC · plus 1 AI run of unknown cost\n/);
  assert.match(written(eight.steps), /Pendulum opened PR #80 \(\*\*1 commit, \+2 −0 across 1 file\*\*\); the issue was closed before it merged\./);
  // A later write (the label's removal lost, so #3 is tidied again): its card is there, so none is written.
  const posted = { id: 101, user: bot, created_at: NOW.toISOString(), updated_at: NOW.toISOString(), body: written(three.steps) };
  const again = await card3(world3([posted]));
  assert.deepEqual([again.result, stepNames(again.steps)], ["had", ["branch", "comments", "timeline"]], "posted once: a merge is final");
  const closedPosted = { ...posted, body: written(eight.steps) };
  assert.equal((await asSelf(() => cardSteps(closedIssue(8), { branch: [pr80], pulls: { 80: whole(pr80) }, comments: [closedPosted] }))).result, "had", "and a close for the same close");
});

test("under a person's login the card records which labels Pendulum takes off after the close, and the scorer counts those removals as Pendulum's", async () => {
  const person = { login: "kirk", type: "User", id: 5 };
  const issue = closedIssue(8);
  const world = (comments = []) => ({ branch: [pr80], pulls: { 80: whole(pr80) }, comments });
  const by = async (fn) => { setSelf("kirk"); try { return await fn(); } finally { setSelf(null); } };
  const body = written((await by(() => cardSteps(issue, world(), { removing: STATE }))).steps);
  assert.deepEqual(doneLines(body, 8).map((r) => [r.closed, r.removed]), [[issue.closed_at, STATE]]);
  const comment = (text, at = NOW.toISOString()) => ({ id: 101, user: person, author_association: "OWNER", created_at: at, updated_at: at, body: text });
  const removal = new Date(+NOW + 5_000).toISOString();
  const counts = (comments, label = STATE[0]) => localPendulumActions({ issue, issueComments: comments, issueTimeline: [{ event: "closed", created_at: issue.closed_at }] })(removal, person, `unlabeled ${label}`);
  assert.deepEqual([counts([comment(body)]), counts([comment(body)], "pendulum:blocked"), counts([])], [true, false, false]);
  // The pass that finds its card there already: the line is added once, and a comment of its own holds it with no card.
  const mine = (c) => c.user.login === "kirk";
  const at = { closed: issue.closed_at, labels: STATE, mine };
  assert.equal(doneWrite([comment(body)], 8, at), null);
  const bare = written((await by(() => cardSteps(issue, world()))).steps);
  const added = doneWrite([comment(bare)], 8, at);
  assert.deepEqual([added.id, added.body], [101, body]);
  // A Blocked card the App wrote on the other route: the edit cannot name this login, so the record goes apart.
  const blocked = { ...comment(bare.replace(/(<!-- pendulum:8:finish-end )[^>]*-->/, '$1{"end":"blocked","at":"2026-01-01T00:00:00Z"} -->')), user: { login: "app[bot]", type: "Bot" }, performed_via_github_app: { id: 77, slug: "app" } };
  const over = await by(() => cardSteps(issue, world([blocked]), { removing: STATE, appId: 77 }));
  assert.deepEqual([over.steps.at(-1).write, over.result === "updated", doneLines(written(over.steps), 8)], ["edit", false, []]);
  assert.deepEqual((await tidy({ number: 8, labels: STATE, due: true, closed: closedIssue(8, LOCAL), local: true, asPerson: true }, { card: over.result })).steps, ["book", "card", "done-record", "label", "card-move", "stop"]);
  const alone = doneWrite([], 8, at);
  assert.equal(counts([comment(`${alone.mark}\n${alone.body}`)]), true);
});

test("finish card (#885): an App's review thread still open on the merged PR is named on the card, linked; one that lands after the merge is written into the card that stands, and nothing else on it changes", async () => {
  const thread = (rootId, resolved) => ({ id: `T${rootId}`, rootId, resolved, author: "chatgpt-codex-connector[bot]", path: "src/store.ts", line: 41, by: "unlisted", writer: false, judged: false, noFinding: false });
  const three = await card3(world3([], { threads: { 4: [thread(7041, false), thread(7042, true)] } }));
  const body = written(three.steps);
  assert.deepEqual([body.includes("pull/4#discussion_r7041"), body.includes("#discussion_r7042")], [true, false]);
  // After the merge: the card standing gets the new thread, in place.
  const clean = written((await card3(world3())).steps);
  let late = null;
  const said = await asSelf(() => drive(lateThreadSteps(repoOf("acme/app"), 3, { prNumbers: [4] }), (s) => (s.read === "comments" ? [{ id: 77, user: bot, created_at: real.issue.closed_at, body: clean }] : s.read === "pr" ? real.pr : s.read === "threads" ? [thread(7043, false)] : (late = s))));
  assert.deepEqual([said, late.write, late.id], ["updated", "edit", 77]);
  assert.deepEqual([late.body.includes("pull/4#discussion_r7043"), late.body.replace(/\n\*\*Unanswered review threads:\*\*[^\n]*/, "")], [true, clean]);
});

test("finish card (#995): a merged PR changed after its card's threads were last read is read again by any tick, not only by its review's own run; once read, it is not read again until it changes", async () => {
  const card = written((await card3(world3())).steps);
  const pr = (updated, repo = "acme/app") => ({ number: 4, merged_at: real.pr.merged_at, updated_at: updated, head: { ref: "pendulum/3", repo: { full_name: repo } } });
  // The Codex connector's review landed after the merge and the card (clockgrove/pendulum-scratch#466, PR #481).
  assert.deepEqual(lateThreadPrs(card, 3, "acme/app", [pr("2026-11-17T02:40:00Z"), pr("2026-11-17T02:40:00Z", "someone/fork")]), [4]);
  // Read again then (no thread open): the card records the PR's 02:40, and the PR is read once more only when it changes after it.
  let edit = null;
  const said = await asSelf(() => drive(lateThreadSteps(repoOf("acme/app"), 3, { prNumbers: [4] }), (s) => (s.read === "comments" ? [{ id: 77, user: bot, created_at: real.issue.closed_at, body: card }] : s.read === "pr" ? { ...real.pr, updated_at: "2026-11-17T02:40:00Z" } : s.read === "threads" ? [] : (edit = s))));
  assert.equal(said, "checked");
  assert.deepEqual([lateThreadPrs(edit.body, 3, "acme/app", [pr("2026-11-17T02:40:00Z")]), lateThreadPrs(edit.body, 3, "acme/app", [pr("2026-11-17T02:41:00Z")])], [[], [4]]);
});

test("finish card (#607): a read-only member's forged stage comment changes nothing on the card; a writer's stage is still a run of unknown cost", async () => {
  const at = "2026-11-17T02:26:00Z";
  let nextId = 950;
  const stage = (login, association, key) => ({ id: (nextId += 1), user: { login, type: "User" }, author_association: association, created_at: at, updated_at: at, body: [`<!-- pendulum:3:progress:work:${key} -->`, "Pendulum work: started.", spendLine({ usd: 999, usdByBilling: { api: 999 }, billing: "api" })].join("\n") });
  // Each author's permission as listComments' reads found it (github.mjs verifyAuthors).
  const verified = (perms) => {
    for (const [login, canPush] of Object.entries(perms)) setVerified("acme/app", login, canPush);
  };
  try {
    const plain = written((await card3(world3())).steps);
    // A member and a collaborator with read access alone: neither counts.
    verified({ "reader-607": false, "triage-607": false });
    assert.equal(written((await card3(world3([stage("reader-607", "MEMBER", "local-f1"), stage("triage-607", "COLLABORATOR", "local-f22")]))).steps), plain, "the same card, figure for figure");
    // A writer's stage comment: a stage of unknown cost, never its $999.
    verified({ "writer-607": true });
    const writer = written((await card3(world3([stage("writer-607", "MEMBER", "local-w1")]))).steps);
    assert.match(writer, /\n### ✅ Merged in 3 min 54 s · \$0\.52 \+ unknown\n/);
    assert.doesNotMatch(writer, /\$999/);
    // The permission's window ending during the card's reads (another repository's writer list starts the list over): the
    // writer verified as the comments were read still counts.
    verified({ "writer2-607": true });
    const rolled = written((await card3(world3([stage("writer2-607", "MEMBER", "local-w2")], { onTimeline: () => setWriters("acme/other", []) }))).steps);
    assert.match(rolled, /\n### ✅ Merged in 3 min 54 s · \$0\.52 \+ unknown\n/);
  } finally {
    setWriters("acme/other", []);
  }
});

test("an oversized summary sheds checks before per-pass figures", () => {
  const d = withSelf(() => data());
  const machine = { system: "linux", arch: "x64", threads: 4 };
  d.stages[0].ledger = [{ label: "work", usd: 0 }];
  d.stages[0].steps = { commands: [{ command: "x".repeat(SUMMARY_MAX), kind: "full", machine, ok: true, ms: [1000, 4000] }] };
  const summary = readClockSummary(`${finishMarker(d.issue)}\n${summaryMarker(d)}`, d.issue);
  assert.deepEqual([summary?.stages[0].checks, summary?.stages[0].passes?.[0].passes], [undefined, 1]);
});

test("finish card (#544): the summary marker carries the card's own figures, from the same finishData, and reads back as written", async () => {
  // Through the module's namespace, so the suite loads on a tree without the summary and this test alone fails there.
  const card = await import("../scripts/lib/finish-card.mjs");
  const work = real.comments.find((c) => c.body.startsWith("<!-- pendulum:3:progress:work:"));
  const key = /^<!-- pendulum:3:progress:(work:[A-Za-z0-9-]+) -->/.exec(work.body)[1];
  // The plain run; and one with a conflict rebase (churn), a sandbox booked after the merge, a sandbox stage with no
  // progress comment whose figures were not reported, and a review whose harness reported none.
  const rebase = comment(911, "2026-11-17T02:26:12Z", `${work.body.replace(/progress:work:\d+/, "progress:work:911")}\n${spendLine({ usd: 0.07, usdByBilling: { api: 0.07 } })}\n<!-- pendulum:rebase-cost {"usd":0.07,"conflict":true} -->`, "2026-11-17T02:26:15Z");
  const late = comment(901, "2026-11-17T03:00:00Z", `<!-- pendulum:3:vendor:${key} -->\nx\n${spendLine({ usd: 0.05, vendorUsd: 0.05 })}`);
  const blind = comment(903, "2026-11-17T02:26:30Z", `<!-- pendulum:3:vendor:review:def -->\nx\n${spendLine({ usd: 0, vendorUsd: null, usdUnknown: 1, usdUnknownWhy: ["sandbox"] })}`);
  const runs = [withSelf(() => data()), withSelf(() => data({ comments: [...withSpend({ review: { usd: 0, usdUnknown: 1, usdUnknownWhy: ["zeroed"] } }), rebase, late, blind], records: real.records.slice(0, 1) }))];
  for (const d of runs) {
    const body = card.finishCardBody(d);
    const [head, line, end, ...rest] = body.split("\n");
    assert.equal(head, finishMarker(3), "the card's own marker first, so one card per Objective still holds");
    assert.match(line, /^<!-- pendulum:3:summary \{[^\n<>]*\} -->$/, "one hidden line, nothing in it that closes the comment");
    assert.equal(end, `<!-- pendulum:3:finish-end {"end":"merged","at":"${d.merged}"} -->`, "how the run ended, for a later write");
    assert.equal(rest.join("\n"), renderFinishCard(d), "the card itself is unchanged under it");
    // It reads back exactly as written.
    const s = card.readSummary(body, 3);
    assert.deepEqual(s, card.finishSummary(d));
    // Every figure is the card's own: its totals, rows and breakdown, never worked out another way.
    const t = card.finishTotals(d);
    assert.deepEqual([s.wallMs, s.cost.usd, s.cost.unknown, s.cost.byBilling, s.cost.why], [t.wall, t.usd, t.unknown, t.byBilling, t.why]);
    assert.equal(s.cost.cents, Math.round(t.usd * 100));
    assert.ok(body.includes(`**${card.costText(s.cost.usd, s.cost.unknown)}`), "the total the card's table shows");
    assert.deepEqual(s.stages.map((x) => [x.kind, x.part, x.model, x.usd, x.unknown, x.byBilling, x.sandbox, x.churn]), d.stages.map((x) => [x.kind, x.part, x.model, x.usd, x.unknown, x.byBilling, x.sandbox, x.churn.map((c) => c.row)]));
    const b = card.spendBreakdown(d);
    assert.deepEqual(s.churn.map((r) => [r.row, r.stages, r.usd, r.cents, r.unknown]), b.churn.map((r) => [r.row, r.stages, r.usd, r.cents, r.unknown]));
    assert.deepEqual(s.asked.map((r) => [r.usd, r.cents, r.unknown]), b.asked.map((r) => [r.usd, r.cents, r.unknown]));
    assert.deepEqual([s.checks, s.commits, s.additions, s.deletions, s.files, s.prs, s.reviews], [d.checks, d.commits, d.additions, d.deletions, d.files, d.prs.map((p) => p.number), { count: d.reviews.count, findings: d.reviews.findings }]);
    assert.equal(s.v, card.SUMMARY_VERSION);
    assert.match(s.pendulum, /^\d+\.\d+\.\d+/);
  }
  // The richer run's figures: a churn row for the rebase, and every run of unknown cost with its reason.
  const rich = card.readSummary(card.finishCardBody(runs[1]), 3);
  assert.deepEqual(rich.churn.map((r) => [r.row, r.stages, r.usd]), [["rebase-conflict", 1, 0.07]]);
  assert.deepEqual(rich.stages.map((x) => [x.kind, x.why]), [["build", []], ["rebase", []], ["review", ["zeroed"]], ["review", ["unreported"]]]);
  assert.deepEqual([rich.sandbox.usd, rich.sandbox.unknown, rich.sandbox.why], [0.05, 1, ["sandbox"]]);
  assert.deepEqual(rich.cost.why, ["sandbox", "unreported", "zeroed"]);
  assert.deepEqual(rich.stageCounts, { work: 1, rebase: 1, review: 2 });

  // A stage's passes by kind, model minutes, tokens and release are its ledger's, through the report's own
  // stagePassFigures: from its usage record here, from the ledger line beside its spend line on newer stages.
  const { stagePassFigures } = await import("../scripts/lib/pass-figures.mjs");
  const pass = (label, usd, started, ended) => ({ label, usd, billing: "api", usdByBilling: { api: usd }, started, ended, tokens: { input: 1000, output: 10, cached: 500, written: 200 } });
  const ledgers = [[pass("work-1", 0.3, "2026-11-17T02:24:40Z", "2026-11-17T02:25:10Z"), pass("answer", 0.05637, "2026-11-17T02:25:20Z", "2026-11-17T02:25:50Z")], [pass("review", 0.163442, "2026-11-17T02:26:21Z", "2026-11-17T02:26:51Z")]];
  const withLedger = withSelf(() => data({ records: real.records.map((r, i) => ({ ...r, ledger: ledgers[i], ran: { pendulum: "0.10.1" }, tokens: { input: 1000 * ledgers[i].length, output: 10, cached: 0, written: 0 } })) }));
  const sum = card.readSummary(card.finishCardBody(withLedger), 3);
  assert.deepEqual(sum, card.finishSummary(withLedger));
  assert.deepEqual(sum.stages.map((x) => x.passes), ledgers.map(stagePassFigures));
  assert.deepEqual(sum.stages.map((x) => x.passes.map((k) => [k.kind, k.passes, k.minutes])), [[["work", 1, 0.5], ["answer", 1, 0.5]], [["review", 1, 0.5]]]);
  assert.deepEqual(sum.stages.map((x) => [x.version, x.tokens.input]), [["0.10.1", 2000], ["0.10.1", 1000]]);
  assert.deepEqual(rich.stages.map((x) => x.passes), [null, null, null, null], "no ledger, no passes: a reader reads the stages");
  assert.deepEqual([rich.passes, rich.modelMinutes], [null, null], "an Objective's passes only when every stage's are known");
  assert.deepEqual([sum.passes, sum.modelMinutes], [{ total: 3, answer: 1, fix: 0 }, 1.5]);
  // A harness pass with no times: its passes count, its model minutes are not known.
  const untimed = withSelf(() => data({ records: real.records.map((r, i) => ({ ...r, ledger: i ? [{ ...ledgers[1][0], started: null }] : ledgers[0] })) }));
  assert.deepEqual([card.finishSummary(untimed).passes.total, card.finishSummary(untimed).modelMinutes], [3, null]);

  // A summary over its bound is written with no stage's passes: a reader then reads the stages.
  const many = Array.from({ length: 200 }, (_, i) => pass(`k${i}x`, 0.001, "2026-11-17T02:24:40Z", "2026-11-17T02:25:10Z"));
  const huge = withSelf(() => data({ records: real.records.map((r) => ({ ...r, ledger: many })) }));
  const hugeBody = card.finishCardBody(huge);
  assert.ok(hugeBody.split("\n")[1].length <= card.SUMMARY_MAX);
  assert.deepEqual(card.readSummary(hugeBody, 3).stages.map((x) => x.passes), [null, null]);
  // Still over it with no stage's passes, or a body over GitHub's 65,536: the card is posted without a summary.
  const crowd = Array.from({ length: 200 }, (_, i) => comment(2000 + i, `2026-11-17T02:25:${String(i % 60).padStart(2, "0")}Z`, `${work.body.replace(/progress:work:\d+/, `progress:work:${7000 + i}`)}\n${spendLine({ usd: 0.01, usdByBilling: { api: 0.01 } })}`));
  const crowded = withSelf(() => data({ comments: [...real.comments, ...crowd] }));
  assert.ok(card.summaryMarker(crowded) === null, "no summary line fits");
  const crowdedBody = card.finishCardBody(crowded);
  assert.equal(crowdedBody, `${finishMarker(3)}\n${card.finishEndMarker(crowded)}\n${renderFinishCard(crowded)}`);
  // 200 stages: like stages fold into one row each, the per-stage list in Run details; the timeline is left out.
  assert.match(crowdedBody, /\| Work ×200 · Opus 5\.5 \| [^|]+ \| \$2\.00 \|/);
  assert.match(crowdedBody, /^Timeline chart left out: 202 stages; the table has every figure\.$/m);
  assert.match(crowdedBody, /\*\*Each stage\*\*\n- 2:24:34 AM Plan \+ build · Opus 5\.5: 1 min 21 s, /);
  assert.equal(card.readSummary(crowdedBody, 3), null);
  // A marker anywhere but the line under the finish marker reads as none.
  const plainBody = card.finishCardBody(runs[0]);
  const [first, second, ...after] = plainBody.split("\n");
  assert.equal(card.readSummary([first, "", second, ...after].join("\n"), 3), null);
  assert.equal(card.readSummary(second, 3), null);

  // A stage with a ledger line takes its passes from it, the source the report reads, even with its usage record read:
  // the record's sub-second times give the same passes but not the same minutes.
  const lined = withSpend({ work: { usd: 0.35637, usdByBilling: { api: 0.35637 } }, review: { usd: 0.163442, usdByBilling: { api: 0.163442 } } });
  const ledgerLine = (i) => `<!-- pendulum:ledger ${JSON.stringify({ v: "0.10.1", p: ledgers[i].map((e) => ({ l: e.label, b: "api", u: e.usd, ms: [Date.parse(e.started), Date.parse(e.ended)], n: [1000, 10, 500, 200] })) })} -->`;
  const withLines = lined.map((c) => (/^<!-- pendulum:3:progress:work:/.test(c.body) ? { ...c, body: `${c.body}\n${ledgerLine(0)}` } : /^<!-- pendulum:3:progress:review:/.test(c.body) ? { ...c, body: `${c.body}\n${ledgerLine(1)}` } : c));
  const subSecond = real.records.map((r, i) => ({ ...r, ledger: ledgers[i].map((e) => ({ ...e, ended: e.ended.replace("Z", ".750Z") })) }));
  const both = withSelf(() => data({ comments: withLines, records: subSecond }));
  assert.deepEqual(card.finishSummary(both).stages.map((x) => x.passes.map((k) => k.minutes)), [[0.5, 0.5], [0.5]], "the ledger line's times, not the record's");

  // A sandbox whose dollars are known but whose usage the vendor did not report keeps its run of unknown cost (as the
  // cost join counts it), on the card and in the summary.
  const keyOf = (stage) => /^<!-- pendulum:3:progress:((?:work|review):[A-Za-z0-9-]+) -->/.exec(real.comments.find((c) => c.body.startsWith(`<!-- pendulum:3:progress:${stage}:`)).body)[1];
  const partial = comment(904, "2026-11-17T02:26:40Z", `<!-- pendulum:3:vendor:${keyOf("review")} -->\nx\n${spendLine({ usd: 0.02, vendorUsd: 0.02, usdUnknown: 1, usdUnknownWhy: ["sandbox"] })}`);
  const sandboxed = withSelf(() => data({ comments: [...real.comments, partial] }));
  assert.deepEqual(sandboxed.sandbox, { usd: 0.02, unknown: 1 });
  assert.match(renderFinishCard(sandboxed), / · plus 1 AI run of unknown cost$/m);
  assert.deepEqual(card.finishSummary(sandboxed).sandbox, { usd: 0.02, cents: 2, unknown: 1, why: ["sandbox"], foreign: [] });
  // A teammate's vendor comment of one of Pendulum's stages is that stage's, no run of its own; one of no stage is a
  // run of unknown cost of its stage's kind, one each. The teammate is a writer (on the writer list); a member who is not
  // counts nothing.
  const teammate = { login: "teammate", type: "User" };
  const theirs = (id, at, key) => ({ ...comment(id, at, `<!-- pendulum:3:vendor:${key} -->\nx\n${spendLine({ usd: 0.5, vendorUsd: 0.5 })}`), user: teammate, author_association: "MEMBER" });
  const theirComments = [...real.comments, theirs(905, "2026-11-17T02:26:41Z", keyOf("work")), theirs(906, "2026-11-17T02:26:42Z", "review:zz9"), theirs(907, "2026-11-17T02:26:43Z", "work:zz8")];
  assert.equal(withSelf(() => data({ comments: theirComments })).sandbox, null, "a MEMBER association alone is no writer's");
  setWriters("clockgrove/pendulum-scratch", ["teammate"]);
  try {
    const foreign = withSelf(() => data({ comments: theirComments }));
    assert.deepEqual(foreign.sandbox, { usd: 0, unknown: 2 });
    assert.deepEqual(card.finishSummary(foreign).sandbox.foreign, ["review", "work"]);
  } finally {
    setWriters("clockgrove/pendulum-scratch", []);
  }

  // Another issue's, another version's or a broken one reads as none.
  const body = card.finishCardBody(runs[0]);
  assert.equal(card.readSummary(body, 4), null);
  assert.equal(card.readSummary(body.replace('"v":1', '"v":2'), 3), null);
  assert.equal(card.readSummary(body.replace(/"usd":0\.35637/, '"usd":"0.35637"'), 3), null);
  assert.equal(card.readSummary(body.replace(/"kind":"build"/, '"kind":"magic"'), 3), null);
});

/**
 * The Done pass's tidy of one closed Objective (dispatch.mjs doneSteps) at NOW, each step answered from `answers` by name
 * (a refusal is thrown in). Returns {result, steps}: its {done, finished}, and its steps' names in order; `removing`, the labels its card is told of.
 */
async function tidy(o, answers = {}) {
  const steps = [];
  let removing = null;
  const result = await drive(doneSteps({ now: NOW, note: () => {}, ...o }), (s) => {
    const name = s.read ?? s.write;
    steps.push(name);
    if (s.removing) removing = s.removing;
    if (answers[name] instanceof Error) throw answers[name];
    return answers[name];
  });
  // `removing` beside them, not among what a deepEqual compares.
  return Object.defineProperty({ result, steps }, "removing", { value: removing });
}
const STATE = ["pendulum:in-review"];
const LOCAL = ["pendulum:objective", "pendulum:local", ...STATE];

test("finish card (#589): the Done pass writes the card before the state label comes off, by the Objective's own route; a passing failure keeps the label for a later tick", async () => {
  const actions = { number: 3, labels: STATE, due: true, closed: closedIssue(3), local: false, asPerson: false };
  assert.deepEqual(await tidy(actions, { card: "posted" }), { result: { done: true, finished: true }, steps: ["book", "card", "label", "card-move", "stop"] });
  assert.deepEqual((await tidy(actions, { card: "updated" })).result, { done: true, finished: true });
  for (const card of ["had", "nothing ran", "no self", refused(403)]) assert.deepEqual(await tidy(actions, { card }), { result: { done: true, finished: false }, steps: ["book", "card", "label", "card-move", "stop"] }, String(card));
  // Under a person's login (a local loop): the card says which label comes off next; with none written, a Done record
  // does before the label. One that fails keeps the label for the next tick.
  const loop = { number: 3, labels: STATE, due: true, closed: closedIssue(3, LOCAL), local: true, asPerson: true };
  assert.deepEqual([(await tidy(loop, { card: "posted" })).steps, (await tidy(loop, { card: "posted" })).removing, (await tidy(actions, { card: "posted" })).removing], [["book", "card", "label", "card-move", "stop"], STATE, []]);
  assert.deepEqual((await tidy(loop, { card: "had" })).steps, ["book", "card", "done-record", "label", "card-move", "stop"]);
  assert.deepEqual(await tidy(loop, { card: "had", "done-record": refused(502) }), { result: { done: false, finished: false }, steps: ["book", "card", "done-record"] });
  // A card met by a passing failure within FINISH_RETRY_MS of the close: the label waits, the open PR is stopped now.
  for (const card of [refused(502), refused(403, { rateLimited: true })]) assert.deepEqual(await tidy(actions, { card, "open-pr": pr80 }), { result: { done: false, finished: false }, steps: ["book", "card", "open-pr", "stop-pr"] });
  // The closing merge's booking on the plan ledger comes first; one a passing failure meets, or records it could not
  // read this tick (bookClosingMerge's `retry`), waits for a later tick too; any other failure goes on to the card.
  for (const book of [refused(502), Object.assign(new Error("records unread"), { retry: true })]) assert.deepEqual(await tidy(actions, { book, "open-pr": pr80 }), { result: { done: false, finished: false }, steps: ["book", "open-pr", "stop-pr"] }, book.message);
  assert.deepEqual((await tidy(actions, { book: new Error("no"), card: "posted" })).steps, ["book", "card", "label", "card-move", "stop"]);
  // Past the window, the tidy goes on without it.
  assert.deepEqual((await tidy({ ...actions, now: new Date(Date.parse(real.issue.closed_at) + FINISH_RETRY_MS) }, { card: refused(502) })).steps, ["book", "card", "label", "card-move", "stop"]);
  // H4: the review stage's own merge left no state label, and its finish is not on record: the card is still written.
  assert.deepEqual(await tidy({ ...actions, labels: [] }, { card: "posted" }), { result: { done: true, finished: true }, steps: ["book", "card", "label", "card-move", "stop"] });
  // Its finish on record (not due), a card left behind on the board: no card, nothing to record. A failed move stops nothing.
  assert.deepEqual(await tidy({ ...loop, labels: [], due: false }, { "card-move": refused(502) }), { result: { done: true, finished: false }, steps: ["label", "card-move", "stop"] });
  // A label GitHub fails for now: no finish is recorded, and the next tick tidies it. One it refuses: the tidy goes on.
  assert.deepEqual(await tidy(actions, { card: "posted", label: refused(502) }), { result: { done: false, finished: true, owed: true }, steps: ["book", "card", "label"] });
  assert.deepEqual(await tidy(actions, { card: "posted", label: refused(403) }), { result: { done: true, finished: true }, steps: ["book", "card", "label", "card-move", "stop"] });
  // Not listed as closed: tidied, no card.
  assert.deepEqual((await tidy({ ...actions, closed: null })).steps, ["label", "card-move", "stop"]);
});

test("finish card (#565 W3): the Action's tick on a pendulum:local Objective's close, before the loop's, leaves its label, so the loop's Done pass still posts its card", async () => {
  // assetgrove #402 and #408: the Action's run on the close came first and took the label, so the loop had none to act on.
  const action = { number: 3, labels: STATE, due: true, closed: closedIssue(3, LOCAL), local: false, asPerson: false };
  assert.deepEqual(await tidy(action, { "open-pr": null }), { result: { done: false, finished: false }, steps: ["open-pr"] }, "the label stays for the loop");
  // A person closed it by hand with its PR still open: the Action leaves its label for the loop, but stops its PR at once.
  assert.deepEqual((await tidy(action, { "open-pr": pr80 })).steps, ["open-pr", "stop-pr"]);
  // The loop's later tick posts the card, then tidies.
  assert.deepEqual(await tidy({ ...action, local: true, asPerson: true }, { card: "posted" }), { result: { done: true, finished: true }, steps: ["book", "card", "label", "card-move", "stop"] });
  // Past the window (its route not running), or with no card due (its finish on record), the Action tidies it as before.
  assert.deepEqual((await tidy({ ...action, now: new Date(Date.parse(real.issue.closed_at) + FINISH_RETRY_MS) })).steps, ["book", "label", "card-move", "stop"]);
  assert.deepEqual((await tidy({ ...action, labels: [], due: false })).steps, ["label", "card-move", "stop"]);
  // An Objective of the Action's own on a local loop: the loop tidies it and posts no card.
  assert.deepEqual((await tidy({ ...action, closed: closedIssue(3), local: true, asPerson: true, now: new Date(Date.parse(real.issue.closed_at) + FINISH_RETRY_MS) })).steps, ["book", "done-record", "label", "card-move", "stop"]);
});

test("finish card (#589 S4): a closed Objective's open PR is stopped while its label waits for the card, on either route, and a stopped one is left alone", async () => {
  // Already a draft with no review label: nothing to stop. Out of draft, or still labelled for review: stopped.
  assert.equal(closedPrNeedsStop({ ...pr80, draft: true, labels: [] }), false);
  assert.equal(closedPrNeedsStop({ ...pr80, draft: true, labels: [{ name: "pendulum:review-trigger" }] }), true);
  assert.equal(closedPrNeedsStop(pr80), true);
  assert.equal(closedPrNeedsStop(null), false, "no open PR");
  const action = { number: 8, labels: STATE, due: true, closed: closedIssue(8, LOCAL), local: false, asPerson: false };
  assert.deepEqual((await tidy(action, { "open-pr": { ...pr80, draft: true, labels: [] } })).steps, ["open-pr"], "no write");
  assert.deepEqual((await tidy(action, { "open-pr": refused(502) })).steps, ["open-pr"], "a failed read stops nothing this tick");
  // Its own route: the card meets a passing failure, the label waits for a later tick, and the open PR is stopped now.
  assert.deepEqual((await tidy({ ...action, closed: closedIssue(8) }, { card: refused(502), "open-pr": pr80 })).steps, ["book", "card", "open-pr", "stop-pr"]);
});

test("#617: a card whose rows' cents are shared out to the total says so once, in the money note; one whose rows are their own figures says nothing", async () => {
  const { SHARED_NOTE } = await import("../scripts/lib/finish-card.mjs");
  // pendulum-scratch #37's figures: $0.302286 and $0.152868 are $0.30 and $0.15 on their own, and $0.46 together.
  const shared = withSelf(() => data({ comments: withSpend({ work: { usd: 0.302286, usdByBilling: { api: 0.302286 } }, review: { usd: 0.152868, usdByBilling: { api: 0.152868 } } }) }));
  const card = renderFinishCard(shared);
  assert.match(card, /\| Review · [^|]+ \| [^|]+ \| \$0\.16 \|\n(?:\|[^\n]*\n)*\| \| \*\*Total\*\* \| [^|]+ \| \*\*\$0\.46\*\* \|/, "the review's row carries the cent that makes the rows add up");
  assert.match(card, /review stage's last line: \$0\.15$/m, "the run log shows the stage's own figure");
  assert.equal(card.split(SHARED_NOTE).length, 2, "said once");
  assert.ok(card.includes(`\n\n${SHARED_NOTE} CI minutes are not included.\n\n<details><summary>Run details</summary>`), "in the money note");
  // The recorded run: $0.35637 and $0.163442 are $0.36 and $0.16, which add up to $0.52 as they are.
  const own = renderFinishCard(withSelf(() => data()));
  assert.ok(!own.includes(SHARED_NOTE) && own.includes("\n\nCI minutes are not included.\n\n<details>"));
  // With the breakdown drawn, the note stays one line: the bars' sentence, then this one.
  const part = (usd) => ({ usd, usdByBilling: { api: usd }, usdByPass: { work: { usd: 0.202286, usdByBilling: { api: 0.202286 } }, fix: { usd: 0.1, usdByBilling: { api: 0.1 } } } });
  const drawn = renderFinishCard(withSelf(() => data({ comments: withSpend({ work: part(0.302286), review: { usd: 0.152868, usdByBilling: { api: 0.152868 } } }) })));
  assert.ok(drawn.includes("**Where the money went**"));
  assert.ok(drawn.includes(`\nBars show recorded dollars only. ${SHARED_NOTE} CI minutes are not included.\n`));
  assert.equal(drawn.split(SHARED_NOTE).length, 2);
});

test("#1750: the Done pass looks for open lines on a closed parent only; a passing failure waits for the next tick, a refusal does not stop the tidy", async () => {
  const parent = { number: 3, labels: STATE, due: false, closed: { ...closedIssue(3), sub_issues_summary: { total: 2, completed: 1 } }, local: false, asPerson: false };
  assert.deepEqual((await tidy(parent)).steps, ["open-lines", "label", "card-move", "stop"]);
  assert.deepEqual(await tidy(parent, { "open-lines": refused(502) }), { result: { done: false, finished: false, owed: true }, steps: ["open-lines"] });
  assert.deepEqual(await tidy(parent, { "open-lines": refused(403) }), { result: { done: true, finished: false }, steps: ["open-lines", "label", "card-move", "stop"] });
  // Past the retry window a passing failure no longer holds the tidy.
  assert.deepEqual((await tidy({ ...parent, now: new Date(+NOW + 48 * 3600_000) }, { "open-lines": refused(502) })).result, { done: true, finished: false });
  assert.deepEqual((await tidy({ ...parent, closed: { ...closedIssue(3), sub_issues_summary: { total: 0, completed: 0 } } })).steps, ["label", "card-move", "stop"]);
  // A tidy only its card brings (no finish due, no state label) reads nothing again.
  assert.deepEqual((await tidy({ ...parent, labels: [] })).steps, ["label", "card-move", "stop"]);
});

test("#1796: only a merged card settles that nothing is late; a change to any pull request of the branch shows", () => {
  const pr = (number, updated_at) => ({ number, updated_at, merged_at: "2026-11-17T02:00:00Z", head: { ref: "pendulum/3", repo: { full_name: "acme/app" } } });
  const question = `${finishMarker(3)}\n<!-- pendulum:3:finish-end ${JSON.stringify({ end: "question", at: "2026-11-17T01:00:00Z" })} -->`;
  assert.deepEqual([lateThreadPrs(question, 3, "acme/app", [pr(4, "2026-11-17T02:40:00Z")]), lateThreadPrs(undefined, 3, "acme/app", [])], [null, null]);
  const at = (...pulls) => changesByBranch(pulls).get("pendulum/3");
  const [older, newer] = [pr(4, "2026-11-17T02:40:00Z"), pr(5, "2026-11-17T03:00:00Z")];
  assert.equal(at(older, newer), at(newer, older));
  assert.notEqual(at(older, newer), at(pr(4, "2026-11-17T02:50:00Z"), newer));
});
