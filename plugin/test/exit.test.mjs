import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appJwt, normalizePem } from "../scripts/lib/app-token.mjs";
import { input, parseArgs, resolveInputs } from "../scripts/lib/inputs.mjs";
import { QUESTION_CAUSE, CUT_OFF_BASIS, EXIT_PROMPT, findingLine, acceptanceEntries, bodyFindings, reviewBody, capReached, commandPaths, decideExit, exitValidation, validationOutweighs, deniedHostsFix, fenceDecidable, isHostName, diffLines, entryKey, fixScopeReason, fixScopeRefused, isPlaceholder, marker, parseExitRecord, protectedPaths, reviewOfValue, reviewSchema, setupPaths, snapComments, pushRefusal, branchMoved, toolchainFile, workflowScopeRefused, workspaceDeclarations } from "../scripts/lib/logic.mjs";
import { noReviewReason, reviewMissed, reviewAnswer, reviewCallEnd, reviewCallTimeout, reviewPost, reviewProduced, reviewRetry, unjudgedEntries } from "../scripts/lib/handoff.mjs";
import { GITHUB_COMMENT_MAX, nextOf, exitRecord, questionComments, scopeRefusal } from "../scripts/lib/session.mjs";
import { exitRecord as recordOfExit } from "../scripts/lib/reconcile.mjs";
import { owedAnswer, reviewConflictExit } from "../scripts/review.mjs";
import { deliverExit } from "../scripts/local.mjs";
import { planJsonFiles } from "../scripts/lib/ledger.mjs";

const ok = { ok: true };
const pr = (body = "## Acceptance\nok", draft = false) => ({ exists: true, draft, body });

test("delivered: PR open, validation green, nothing unaddressed", () => {
  assert.deepEqual(decideExit({ harness: ok, pr: pr(), commits: 3, validation: { passes: 1, green: true } }), { exit: "delivered", reason: "" });
});

test("#792: a delivered exit with an unproven acceptance entry Blocks before review and merge, naming it; none delivers as before", () => {
  const green = { passes: 1, green: true };
  const decide = (exitJson) => decideExit({ harness: ok, pr: pr(), commits: 2, validation: green, record: parseExitRecord(exitJson) });
  const sandbox = decide('{"exit":"delivered","reason":"","questions":[],"unproven":[{"entry":"CI=true pnpm test:browser passes","command":"CI=true pnpm test:browser","why":"sandbox","hosts":[]}]}');
  assert.deepEqual(sandbox, { exit: "blocked", cause: "work", unprovenEntries: ["CI=true pnpm test:browser passes"], reason: 'delivered with 1 acceptance entry not proven through its stated path: "CI=true pnpm test:browser passes" (`CI=true pnpm test:browser`): the harness\'s sandbox cannot run it; the check belongs in CI as a required check listed in `PENDULUM_CI_CHECKS` (docs/INSTALL.md), so no merge goes ahead without it' });
  const host = decide('{"exit":"delivered","unproven":[{"entry":"the browser test passes","command":"pnpm exec playwright install chromium","why":"denied-host","hosts":["Storage.googleapis.com"]}]}');
  assert.equal(host.reason, 'delivered with 1 acceptance entry not proven through its stated path: "the browser test passes" (`pnpm exec playwright install chromium`): the sandbox denied `storage.googleapis.com`');
  assert.match(deniedHostsFix(host.deniedHosts, [], "runner"), /applies `pendulum:host:storage\.googleapis\.com` to this issue.*add it to the Pendulum workflow's `allowed_domains` input/);
  assert.equal(decide('{"exit":"delivered","unproven":"browser not run"}').exit, "blocked", "an unreadable field fails closed");
  for (const none of ['{"exit":"delivered"}', '{"exit":"delivered","unproven":[]}']) assert.deepEqual(decide(none), { exit: "delivered", reason: "" });
  const one = '{"entry":"CI=true pnpm test:browser passes","command":"CI=true pnpm test:browser","why":"sandbox"}';
  const record = parseExitRecord(`{"exit":"delivered","unproven":[${one}]}`);
  const baseWait = { passes: 1, green: false, baseFailure: "browser fails on main too", baseWait: { branch: "main", sha: "abc1234", jobs: ["browser"] } };
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 2, validation: baseWait, record }).exit, "blocked", "a base wait never hands it to review");
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 2, validation: baseWait, record: parseExitRecord('{"exit":"delivered"}') }).exit, "waiting");
  assert.equal(deliverExit(record).exit, "blocked", "pendulum deliver never marks it ready");
  assert.deepEqual(deliverExit(parseExitRecord('{"exit":"delivered","reason":""}')), { exit: "delivered", reason: "", cause: "work" });
  const asked = decide(`{"exit":"question","questions":[{"question":"which port?","test":"contract","existing":"port 80"}],"unproven":[${one}]}`);
  assert.equal(asked.exit, "blocked");
  assert.match(asked.reason, /^a Question with 1 acceptance entry not proven .*\. It also asks: "which port\?"$/);
  const many = decide(`{"exit":"delivered","unproven":[${Array.from({ length: 5 }, (_, i) => `{"entry":"entry ${i} ${"x".repeat(300)}","command":"${"y".repeat(300)}","why":"other"}`).join(",")}]}`);
  assert.ok(many.reason.endsWith("; and 2 more") && many.reason.length < 1000, many.reason);
});

test("#1180: the Block quotes the error an unproven entry's command failed with, on one line", () => {
  const error = "[2:2:1213/100734.745286:FATAL:chrome/browser/process_singleton_posix.cc:297] Check failed: . socket() failed: Operation not permitted (1)";
  const record = parseExitRecord(JSON.stringify({ exit: "delivered", unproven: [{ entry: "2", command: "node scripts/replay-quest.mjs", why: "sandbox", error: `${error}\nReceived \`signal\` 6` }] }));
  assert.equal(record.unproven[0].error, `${error} Received 'signal' 6`);
  const block = decideExit({ harness: ok, pr: pr(), commits: 2, validation: { passes: 1, green: true }, record });
  assert.equal(block.exit, "blocked");
  assert.ok(block.reason.includes(record.unproven[0].error), block.reason);
});

test("#1180: a worker's own Block quotes the error its unproven entry's command failed with", () => {
  const error = "[2:2:1213/100734.745286:FATAL:chrome/browser/process_singleton_posix.cc:297] Check failed: . socket() failed: Operation not permitted (1)";
  const own = parseExitRecord(JSON.stringify({ exit: "blocked", reason: "the browser would not start", unproven: [{ entry: "2", command: "node scripts/replay-quest.mjs", why: "sandbox", error }] }));
  const stopped = decideExit({ harness: ok, pr: pr(), commits: 2, validation: { passes: 1, green: true }, record: own });
  assert.equal(stopped.exit, "blocked");
  assert.ok(stopped.reason.includes(own.unproven[0].error), stopped.reason);
});

test("#811: an unproven entry naming a listed required check as its check is proven by it; an unlisted one still Blocks", () => {
  const green = { passes: 1, green: true };
  const entry = (check) => `{"entry":"the Godot pack tests pass","command":"cd packages/assetgrove-godot && pnpm test","why":"sandbox"${check ? `,"check":"${check}"` : ""}}`;
  const decide = (json, ciChecks) => decideExit({ harness: ok, pr: pr(), commits: 2, validation: green, record: parseExitRecord(json), ciChecks });
  assert.deepEqual(decide(`{"exit":"delivered","unproven":[${entry("ci")}]}`, ["ci"]), { exit: "delivered", reason: "" });
  assert.deepEqual(deliverExit(parseExitRecord(`{"exit":"delivered","reason":"","unproven":[${entry("ci")}]}`), ["ci"]), { exit: "delivered", reason: "", cause: "work" });
  const unlisted = decide(`{"exit":"delivered","unproven":[${entry("pack")}]}`, ["ci"]);
  assert.equal(unlisted.exit, "blocked");
  assert.match(unlisted.reason, /it names `pack`, which is not a required check here \(the required checks are `ci`\)/);
  const unnamed = decide(`{"exit":"delivered","unproven":[${entry("")}]}`, ["ci"]);
  assert.match(unnamed.reason, /names no required check that runs it \(the required checks are `ci`\): the worker names the one that does as the entry's `check`/);
  const mixed = decide(`{"exit":"delivered","unproven":[${entry("ci")},{"entry":"the browser test passes","command":"pnpm test:browser","why":"other"}]}`, ["ci"]);
  assert.match(mixed.reason, /^delivered with 1 acceptance entry not proven .*"the browser test passes"/);
});

test("question: the harness's exit record says so; the PR body is never read", () => {
  const green = { passes: 1, green: true };
  const record = { exit: "question", reason: "", questions: ["is this wire shape acceptable?"] };
  assert.deepEqual(decideExit({ harness: ok, pr: pr(), commits: 1, validation: green, record }), { exit: "question", reason: "question: is this wire shape acceptable?", question: "is this wire shape acceptable?" });
  assert.equal(decideExit({ harness: ok, pr: pr("## Assumptions\n1. QUESTION: does the API change?"), commits: 1, validation: green, record: { exit: "delivered", reason: "", questions: [] } }).exit, "delivered", "the word in the body decides nothing");
  assert.equal(decideExit({ harness: ok, pr: pr("1. Resolved (was a QUESTION)."), commits: 1, validation: green, record: null }).exit, "delivered");
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 1, validation: green, record, question: false }).exit, "delivered", "the review job's draft state overrides");
});

test("#1731: a Question that part of an acceptance entry is not delivered stands when it names the entry's words", () => {
  const ask = { question: "Entry 2 asks that the export lists cancelled orders. The orders table keeps none after 30 days, so the export lists the last 30 days of them. Close without the older ones?", test: "entry", existing: "the export lists every order, cancelled ones included" };
  const stands = parseExitRecord(JSON.stringify({ exit: "question", questions: [ask] }));
  assert.deepEqual([stands.exit, stands.questions, stands.unfounded], ["question", [ask.question], undefined]);
  assert.deepEqual(parseExitRecord(JSON.stringify({ exit: "question", questions: [{ ...ask, existing: "" }] })).unfounded, [ask.question]);
});

test("#1225: a worker's long Question, a backticked command in it, is whole in its Question comment; the reason stays the short form", () => {
  const question = `Please run, outside the sandbox with the gateway key, at this branch's head b4193232: \`pnpm install --frozen-lockfile && VERCEL_AI_GATEWAY_API_KEY=<key> node scripts/prove-acceptance.mjs --entry 3 --out proofs/entry-3.json\`, then paste its last line here. ${"The run needs the live gateway. ".repeat(8)}`;
  const record = parseExitRecord(JSON.stringify({ exit: "question", questions: [{ question, test: "access", existing: "the sandbox holds no gateway key" }] }));
  const decision = decideExit({ harness: ok, pr: null, commits: 0, validation: null, record });
  assert.ok(decision.reason.length < question.length, "the one-line places get the short form");
  const comments = questionComments({ issue: 7, runId: "r1", stage: "work", reason: decision.reason, question: decision.question });
  assert.equal(comments.length, 1);
  assert.ok(comments[0].body.includes(question), comments[0].body);
});

test("#1225: a Question past GitHub's comment limit goes on across comments, each within it, the parts the whole question", () => {
  const question = `run \`node scripts/replay.mjs --seed 42\` on each of these: ${Array.from({ length: 9000 }, (_, i) => `case-${i}`).join(" ")}`;
  const comments = questionComments({ issue: 7, runId: "r1", at: "@dev ", stage: "work", reason: "question: run it", question, pr: { number: 8 } });
  assert.ok(comments.length > 1);
  for (const c of comments) assert.ok(c.mark.length + 1 + c.body.length <= GITHUB_COMMENT_MAX);
  const part = (body) => body.slice(body.indexOf("\n```\n") + 5, body.lastIndexOf("\n```"));
  assert.equal(comments.map((c) => part(c.body)).join(""), question);
});

test("parseExitRecord: the first JSON object with a known exit, from a file or a harness answer", () => {
  assert.deepEqual(parseExitRecord('{"exit":"question","questions":["which port?"],"reason":""}'), { exit: "question", reason: "", questions: ["which port?"], unfounded: ["which port?"] });
  assert.deepEqual(parseExitRecord('Sure, here it is:\n```json\n{"exit": "delivered"}\n```'), { exit: "delivered", reason: "", questions: [] });
  assert.deepEqual(parseExitRecord('{"note":"not an exit"} {"exit":"blocked","reason":"no credential","questions":[{"question":"q1"}]}'), { exit: "blocked", reason: "no credential", questions: ["q1"] });
  assert.equal(parseExitRecord('{"exit":"maybe"}'), null);
  assert.equal(parseExitRecord("QUESTION: prose only"), null);
  assert.equal(parseExitRecord(""), null);
  assert.equal(isPlaceholder("<!-- pendulum:placeholder -->\nPendulum reviewer: no findings"), true);
  assert.equal(isPlaceholder("No findings here"), false);
});

test("blocked: each reason in the worker contract, in priority order", () => {
  const green = { passes: 1, green: true };
  assert.equal(decideExit({ harness: { ok: false, died: 2 }, pr: pr(), commits: 1, validation: green }).reason, "worker process died twice");
  assert.equal(decideExit({ harness: { ok: false, timedOut: true }, pr: pr(), commits: 1, validation: green }).reason, "time cap reached");
  assert.equal(decideExit({ harness: { ok: false, budgetExceeded: true }, pr: pr(), commits: 1, validation: green }).reason, "dollar cap reached");
  assert.match(decideExit({ harness: ok, pr: pr(), commits: 1, validation: green, protectedHits: [".github/workflows/ci.yml"] }).reason, /touched protected path \.github\/workflows\/ci\.yml/);
  assert.equal(decideExit({ harness: ok, pr: null, commits: 0 }).reason, "worker ended without commits or a PR");
  // A project's parent with nothing left to build asks whether the project is done (#1780); only when its worker says it delivered.
  const whole = (exit, parent = true, more = {}) => decideExit({ harness: ok, pr: null, commits: 0, record: { exit, reason: "", ...more }, parent });
  assert.deepEqual([whole("delivered"), whole("delivered", false), whole("blocked")].map((d) => [d.exit, d.whole]), [["question", true], ["blocked", undefined], ["blocked", undefined]]);
  assert.deepEqual(whole("delivered", true, { unproven: [{ entry: "3", command: "npm run e2e", error: "denied", why: "sandbox" }] }).unprovenEntries, ["3"], "an entry it could not prove holds the project");
  const waits = decideExit({ harness: ok, pr: null, commits: 0, record: { exit: "delivered", reason: "", unproven: [{ entry: "3", command: "npm run e2e", error: "denied", why: "sandbox", check: "e2e" }] }, ciChecks: ["e2e"], parent: true });
  assert.deepEqual([waits.whole, waits.reason.includes('"3"'), waits.reason.includes("`e2e`")], [true, true, true], "one only a required check runs is named to whoever closes the project");
  assert.deepEqual([recordOfExit({ kind: "question", stage: "work", whole: true }).whole, recordOfExit({ kind: "blocked", stage: "work", whole: true }).whole], [true, undefined]);
  assert.equal(decideExit({ harness: { ok: false, error: "boom" }, pr: null, commits: 0 }).reason, "worker ended without commits: boom");
  assert.equal(decideExit({ harness: ok, pr: null, commits: 2 }).reason, "no PR could be opened for the branch");
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 2, validation: { passes: 2, green: false } }).reason, "validation red after Pendulum's second pass");
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 2, validation: { passes: 1, green: false } }).reason, "validation red after Pendulum's first pass");
  assert.deepEqual(decideExit({ harness: ok, pr: pr(), commits: 2, validation: green, reviewUnaddressed: 2 }), { exit: "blocked", reason: "2 reviewer finding(s) still open after the answer pass", cause: "work", findingsOpen: true });
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 2, validation: green, record: { exit: "blocked", reason: "The migration needs a credential the runner lacks.", questions: [] } }).reason, "worker blocked: The migration needs a credential the runner lacks.");
  assert.equal(decideExit({ harness: { ok: false, error: "harness error" }, pr: pr(), commits: 2, validation: green }).reason, "harness error");
});

test("deniedHosts: a blocked exit record's host names, checked for DNS shape, become the decision's and the local fix", () => {
  const rec = parseExitRecord(JSON.stringify({ exit: "blocked", reason: "the proof needs the download host", deniedHosts: [" Downloads.Example.com ", "downloads.example.com", "cdn.example.org", "10.0.0.1", "example.com:443", "*.example.net", "https://x.example.com/a", "a b.example.com", "`x`.example.com", "localhost", "-bad.example.com", 7] }));
  assert.deepEqual(rec.deniedHosts, ["downloads.example.com", "cdn.example.org"], "host names only, lower case, once each");
  assert.equal(parseExitRecord('{"exit":"blocked","reason":"x","deniedHosts":["1.2.3.4"]}').deniedHosts, undefined, "none valid, none kept");
  assert.equal(parseExitRecord('{"exit":"delivered","deniedHosts":["cdn.example.org"]}').deniedHosts, undefined, "only a Block carries them");
  assert.equal(parseExitRecord(JSON.stringify({ exit: "blocked", deniedHosts: Array.from({ length: 20 }, (_, i) => `h${i}.example.com`) })).deniedHosts.length, 10);
  for (const h of ["a.b", "xn--bcher-kva.example", "a-b.c-d.example.com"]) assert.equal(isHostName(h), true, h);
  for (const h of ["example", "1.2.3.4", "a..b.com", "a.b-.com", `${"a".repeat(64)}.com`, "A.COM", "a.com.", "a.com/x", "@a.com"]) assert.equal(isHostName(h), false, h);
  const green = { passes: 1, green: true };
  assert.deepEqual(decideExit({ harness: ok, pr: pr(), commits: 2, validation: green, record: rec }), { exit: "blocked", reason: "worker blocked: the proof needs the download host", cause: "setup", deniedHosts: rec.deniedHosts });
  assert.deepEqual(decideExit({ harness: ok, pr: null, commits: 0, record: rec }).deniedHosts, rec.deniedHosts, "a Block before any commit keeps the worker's reason and hosts");
  assert.equal(decideExit({ harness: ok, pr: null, commits: 0, record: rec }).reason, "worker blocked: the proof needs the download host");
  assert.equal(decideExit({ harness: ok, pr: null, commits: 0, record: { exit: "blocked", reason: "x", questions: [] } }).deniedHosts, undefined, "without hosts no host fix");
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 1, validation: green, protectedHits: [".github/x"], record: rec }).deniedHosts, undefined, "a Block of Pendulum's own carries no host fix");
  assert.equal(deniedHostsFix(["cdn.example.org"]), "The local sandbox denied `cdn.example.org`. If the Objective needs it, a person who can push applies `pendulum:host:cdn.example.org` to this issue, which opens it to this Objective alone, then resumes. To open it to every Objective, add it to `PENDULUM_LOCAL_DOMAINS` (a running `serve` takes the workflow's at its next settings read, your shell's when it restarts), then resume.");
  assert.match(deniedHostsFix(["a.example.com", "b.example.com"]), /denied `a\.example\.com`, `b\.example\.com`\. If the Objective needs them, .*To open them to every Objective, add them to `PENDULUM_LOCAL_DOMAINS`/);
  assert.match(deniedHostsFix(["github.com", "a.cdn.example.com", "b.example.com"], ["github.com", "*.cdn.example.com"]), /denied `b\.example\.com`\./, "hosts already allowed are left out");
  assert.equal(deniedHostsFix(["github.com"], ["github.com"]), null, "allowed already: the generic fix stands");
  assert.equal(deniedHostsFix(["not a host"]), null);
  assert.match(EXIT_PROMPT, /"deniedHosts"/);
});

test("a question with red validation is blocked, not question", () => {
  assert.equal(decideExit({ harness: ok, pr: pr(), commits: 1, validation: { passes: 2, green: false }, record: { exit: "question", reason: "", questions: ["x"] } }).exit, "blocked");
});

test("review: findings parse from a fenced block and snap to diff lines", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const lines = diffLines(diff);
  assert.deepEqual([...lines["src/a.ts"].lines].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(lines["src/a.ts"].first, 2);
  assert.equal(lines["src/new.ts"].first, 1);
  assert.equal(lines["old.ts"], undefined, "a deleted file has no right side");
  const findings = [{ path: "src/a.ts", line: 3, body: "acceptance 1: b is unused" }, { path: "src/a.ts", line: 99, body: "rule x" }, { path: "elsewhere.ts", line: 1, body: "acceptance 2" }, { body: "" }];
  const comments = snapComments(findings, diff);
  assert.deepEqual(comments, [
    { path: "src/a.ts", line: 3, side: "RIGHT", body: "acceptance 1: b is unused" },
    { path: "src/a.ts", line: 2, side: "RIGHT", body: `${findingLine({ path: "src/a.ts", line: 99 })}\n**Finding on \`src/a.ts\` line 99**, which this PR's diff does not show, so it is placed here:\n\nrule x`, at: { path: "src/a.ts", line: 99, body: "rule x" } },
    // line 1 is a context line in the hunk, so it is kept
    { path: "src/a.ts", line: 1, side: "RIGHT", body: `${findingLine({ path: "elsewhere.ts", line: 1 })}\n**Finding on \`elsewhere.ts\` line 1**, which this PR's diff does not show, so it is placed here:\n\nacceptance 2`, at: { path: "elsewhere.ts", line: 1, body: "acceptance 2" } },
  ]);
  // No diff line at all: the findings come back unplaced, for postReview to set out in the review body.
  assert.deepEqual(snapComments(findings, "").map((c) => [c.path, c.line]), [["src/a.ts", 3], ["src/a.ts", 99], ["elsewhere.ts", 1]]);
});

test("review: the issue's acceptance entries are the list under its exact Acceptance heading, by label or position", () => {
  const body = [
    "### Outcome",
    "- not an entry: the outcome section",
    "",
    "### Acceptance",
    "- **A:** the widget stays keyboard-reachable,",
    "  from every view.",
    "- **B:** the limit stays in place. The fallback stays available, so callers are unaffected.",
    "- The heading shows the display name.",
    "  - a nested note joins its entry",
    "```",
    "- inside a fence: not an entry",
    "```",
    "",
    "#### API",
    "1. [ ] numbered and checked, under a sub-heading",
    "",
    "### Context",
    "- not an entry",
  ].join("\n");
  assert.deepEqual(acceptanceEntries(body), [
    { id: "A", text: "**A:** the widget stays keyboard-reachable, from every view." },
    { id: "B", text: "**B:** the limit stays in place. The fallback stays available, so callers are unaffected." },
    { id: "3", text: "The heading shows the display name. - a nested note joins its entry" },
    { id: "4", text: "numbered and checked, under a sub-heading" },
  ]);
  assert.deepEqual(acceptanceEntries("## Want\n- something"), [], "no acceptance heading: the reviewer names the entries itself");
  // A heading that only mentions acceptance words is not the section: the reviewer names the entries from the issue (#417).
  const designNotes = "## Selection criteria for the ranking model\n- recall over precision\n- **R:** cheap to rerun\n\n## Done when\n- one\n\n## Acceptance criteria\n- two\n\n**Acceptance**\n- three";
  assert.deepEqual(acceptanceEntries(designNotes), []);
  assert.deepEqual(acceptanceEntries("## acceptance ##\n- one").map((e) => e.text), ["one"], "the heading's case and closing hashes are formatting");
  assert.deepEqual(acceptanceEntries("## Acceptance\n- **A:** one\n- **A:** two").map((e) => e.id), ["A", "2"], "a repeated label falls back to the position");
  assert.equal(entryKey("**B:**"), "B");
  assert.notEqual(entryKey("1.2"), entryKey("12"), "nested numbering keeps its dot");
  // No English lead word is read off an id: the reviewer is held to the ids themselves (reviewSchema).
  assert.notEqual(entryKey("acceptance B"), entryKey("B"));
});

test("review: the answer is the run's structured value; judgments of entries the issue lacks are dropped", () => {
  const r = reviewOfValue({ acceptance: [{ entry: "B", met: false, path: "src/a.ts", line: 3, evidence: "the limit is gone", deferred: false, decision: null }, { entry: 2, met: true }, { entry: "C", met: "yes" }], comments: [] });
  assert.deepEqual(r, { comments: [], acceptance: [{ entry: "B", met: false, path: "src/a.ts", line: 3, evidence: "the limit is gone" }, { entry: "2", met: true, path: null, line: null, evidence: "" }], parsed: true });
  assert.deepEqual(reviewOfValue({ comments: [{ path: "a", line: 1, body: "x" }] }), { comments: [{ path: "a", line: 1, body: "x" }], acceptance: null, parsed: true });
  for (const v of [null, undefined, "prose only", [{ path: "a" }], { verdict: "ok" }]) assert.equal(reviewOfValue(v).parsed, false, JSON.stringify(v));
  // With the issue's ids, an entry written any other way ("acceptance B", "AC B") is no judgment: B is unjudged.
  const named = reviewOfValue({ acceptance: [{ entry: "acceptance B", met: true }, { entry: "AC B", met: true }, { entry: "A", met: true }], comments: [] }, ["A", "B"]);
  assert.deepEqual(named.acceptance.map((a) => a.entry), ["A"]);
  assert.deepEqual(unjudgedEntries(named, [{ id: "A" }, { id: "B" }]), ["B"]);
  // Where no schema held the answer (Copilot, post-review), ids compare by entryKey: a not-met "b." is B's judgment.
  assert.deepEqual(reviewOfValue({ acceptance: [{ entry: "b.", met: false }], comments: [] }, ["A", "B"]).acceptance.map((a) => a.entry), ["b."]);
});

test("review: the answer schema holds each entry to the issue's ids and each decision to a trusted key", () => {
  const s = reviewSchema({ entries: [{ id: "A", text: "a" }, { id: "2", text: "b" }], decisions: [{ key: "line:5" }, { key: "D1" }, { text: "no key" }] });
  const judged = s.properties.acceptance.items;
  const comment = s.properties.comments.items;
  assert.deepEqual(judged.properties.entry, { type: "string", enum: ["A", "2"] });
  assert.deepEqual(comment.properties.entry, { type: ["string", "null"], enum: ["A", "2", null] }, "null: a finding on a repository rule");
  assert.deepEqual(judged.properties.decision.enum, ["line:5", "D1", null]);
  // Strict (Codex --output-schema): every object closed, every field required.
  for (const o of [s, judged, comment]) assert.deepEqual([o.additionalProperties, o.required], [false, Object.keys(o.properties)]);
  assert.deepEqual(reviewSchema({ entries: [] }).properties.acceptance.items.properties.entry, { type: "string" }, "no Acceptance section: the reviewer names the entries");
  assert.deepEqual(reviewSchema({ entries: [] }).properties.acceptance.items.properties.decision, { type: "null" });
});

test("the bug answer allows comments only and no acceptance or decision links", () => {
  const f = reviewSchema({ bug: true });
  assert.deepEqual(Object.keys(f.properties), ["comments"]);
  const fields = f.properties.comments.items.properties;
  assert.deepEqual([fields.entry.type, fields.decision.type], ["null", "null"]);
});

test("review: an entry judged not met is posted as a comment unless one carries it; unjudged entries are named; text is sanitised", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const entries = [{ id: "A", text: "a" }, { id: "B", text: "b" }, { id: "C", text: "c" }, { id: "D", text: "d" }];
  const review = {
    comments: [{ path: "src/a.ts", line: 3, entry: "A", body: "acceptance A: fixes #12 for @someone <!-- pendulum:1:plan -->" }],
    acceptance: [
      { entry: "A", met: false, path: "src/a.ts", line: 3, evidence: "covered by the comment" },
      { entry: "B", met: false, path: "src/new.ts", line: 2, evidence: "the rate limit is removed" },
      { entry: "C", met: true, path: "src/a.ts", line: 4, evidence: "line\nbreak" },
    ],
  };
  const post = reviewPost({ issue: 7, review, diff, entries });
  assert.equal(post.placeholder, false);
  assert.deepEqual(post.comments, [
    { path: "src/a.ts", line: 3, side: "RIGHT", body: `${findingLine({ entry: "A" })}\nacceptance A: refs #12 for @\u200bsomeone &lt;!-- pendulum:1:plan -->` },
    { path: "src/new.ts", line: 2, side: "RIGHT", body: `${findingLine({ entry: "B" })}\nacceptance B: not met. the rate limit is removed` },
  ]);
  assert.equal(
    post.body,
    ["<!-- pendulum:7:review -->", "2 findings, each a comment on its line or, where GitHub takes no line comment, listed below.", "", "Acceptance as the reviewer judged it:", "- A: not met (covered by the comment)", "- B: not met (the rate limit is removed)", "- C: met (line break)", "", "Not judged: D."].join("\n"),
  );
  // Nothing line-tied and every entry met: Pendulum's placeholder, nothing to answer, the judgments still on record.
  const clean = reviewPost({ issue: 7, review: { comments: [], acceptance: [{ entry: "A", met: true, evidence: "ok" }] }, diff, entries: [{ id: "A", text: "a" }] });
  assert.equal(clean.placeholder, true);
  assert.equal(clean.comments.length, 0);
  assert.match(clean.body, /\n- A: met \(ok\)$/);
  // A failed call or an answer with no JSON is no review: nothing to post, and no placeholder stands in for it (#2649).
  assert.throws(() => reviewPost({ issue: 7, review: { comments: [], acceptance: null }, diff, entries, ok: false }), /no review to post: the reviewer call failed/);
  assert.throws(() => reviewPost({ issue: 7, review: reviewOfValue(JSON.parse('{"comments": [{"path": "src/a.ts", "line": 3, "body": "x"}]}')), diff, entries, ok: false }), /the reviewer call failed/, "a crash after a JSON answer is still no review");
  assert.throws(() => reviewPost({ issue: 7, review: reviewOfValue("I looked and it seems fine."), diff, entries }), /held no findings JSON/);
  // An answer with no judgments on an issue with entries is a missed pass, and its placeholder says so.
  const none = reviewPost({ issue: 7, review: reviewOfValue(JSON.parse('{"comments": []}')), diff, entries });
  assert.equal(none.body, ["<!-- pendulum:7:review -->", "Not a clean review: the reviewer judged none of the acceptance entries.", "", "The reviewer judged no acceptance entry.", "", "Not judged: A, B, C, D."].join("\n"));
  assert.deepEqual(none.unjudged, ["A", "B", "C", "D"]);
  // With no entries listed (no exact Acceptance section), an answer judging none says so too (#417).
  const unnamed = reviewPost({ issue: 7, review: reviewOfValue(JSON.parse('{"acceptance": [], "comments": []}')), diff, entries: [] });
  assert.equal(unnamed.body, ["<!-- pendulum:7:review -->", "Not a clean review: the reviewer judged none of the acceptance entries.", "", "The reviewer judged no acceptance entry."].join("\n"));
  const namedClean = reviewPost({ issue: 7, review: reviewOfValue(JSON.parse('{"acceptance": [{"entry": "W1", "met": true}], "comments": []}')), diff, entries: [] });
  assert.match(namedClean.body, /^No findings\.\n\nAcceptance as the reviewer judged it:\n- W1: met$/m);
});

test("#963: which entry a finding covers is its `entry` field and Pendulum's record of it, never an `acceptance X:` prefix in its text", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const judged = [{ entry: "A", met: false, path: "src/a.ts", line: 3, evidence: "gone" }];
  const count = ({ comments = [], open = [] }) => reviewPost({ issue: 7, review: { comments, acceptance: judged }, diff, entries: [{ id: "A", text: "a" }], open }).comments.length;
  assert.equal(count({ comments: [{ path: "src/a.ts", line: 3, body: "acceptance A: the limit is gone" }] }), 2, "a body prefix covers nothing: Pendulum adds the entry's own");
  assert.equal(count({ open: [{ body: "acceptance A: not met." }] }), 1, "an open finding's prose names no entry");
  assert.equal(count({ open: [{ body: `${findingLine({ entry: "A" })}\nnot met.` }] }), 0, "the entry in Pendulum's record on an open finding does");
});

test("#970: a not-met finding set out in the review body keeps its record's entry, so the next review adds no second one", () => {
  const judged = [{ entry: "A", met: false, path: "src/a.ts", line: 3, evidence: "x <!-- y" }];
  const post = (open = []) => reviewPost({ issue: 7, review: { comments: [], acceptance: judged }, diff: "", entries: [{ id: "A", text: "a" }], open });
  const first = post();
  assert.equal(first.comments.length, 1);
  // GitHub takes no line comment for it: it goes in the review body, and the next review reads it back from there.
  const open = bodyFindings(reviewBody("review", first.comments)).map((f) => ({ body: f.body }));
  assert.equal(open.length, 1);
  assert.equal(post(open).comments.length, 0);
});

test("#634: a not-met entry naming a trusted decision's exact key gets no comment and the body names that decision; any other key is a plain not met", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const url = "https://github.com/acme/app/issues/7#issuecomment-6931495149";
  const decisions = [{ key: "comment:6931495149", author: "kirk", at: "2026-11-16T10:00:00Z", body: "Entry A is mine after the merge.", url }];
  const judged = (entry, decision, path, line) => ({ entry, met: false, decision, path, line });
  // B names a key that is no trusted decision's (a comment by someone without write access is never among them).
  const review = reviewOfValue({ acceptance: [judged("A", "comment:6931495149", "src/a.ts", 3), judged("B", "comment:5", "src/new.ts", 2)], comments: [] });
  const post = reviewPost({ issue: 7, review, diff, entries: [{ id: "A", text: "a" }, { id: "B", text: "b" }], decisions });
  assert.deepEqual(post.comments.map((c) => c.body), [`${findingLine({ entry: "B" })}\nacceptance B: not met.`]);
  assert.deepEqual(post.body.split("\n").filter((l) => l.includes("kirk") && l.includes(url)).map((l) => l.slice(0, 13)), ["- A: not met;"]);
});

test("#634: an entry whose finding is already open on the PR gets no second not-met comment", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const review = { comments: [], acceptance: [{ entry: "A", met: false, path: "src/a.ts", line: 3, evidence: "" }, { entry: "B", met: false, path: "src/new.ts", line: 2, evidence: "" }] };
  const post = reviewPost({ issue: 7, review, diff, entries: [{ id: "A", text: "a" }, { id: "B", text: "b" }], open: [{ id: 5, path: "src/a.ts", line: 3, body: `${findingLine({ entry: "A" })}\nacceptance A: not met. the limit is gone` }] });
  assert.deepEqual(post.comments.map((c) => c.body), [`${findingLine({ entry: "B" })}\nacceptance B: not met.`]);
});

test("#638: an open finding about to be judged again holds back no not-met comment", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const review = { comments: [], acceptance: [{ entry: "A", met: false, path: "src/a.ts", line: 3, evidence: "" }] };
  const open = [{ id: 5, path: "src/a.ts", line: 3, body: `${findingLine({ entry: "A" })}\nacceptance A: not met. the limit is gone`, answer: { at: "2026-11-17T10:00:00Z", verdict: null, settled: false } }];
  const post = reviewPost({ issue: 7, review, diff, entries: [{ id: "A", text: "a" }], open: owedAnswer(open) });
  assert.deepEqual(post.comments.map((c) => c.body), [`${findingLine({ entry: "A" })}\nacceptance A: not met.`]);
});

test("review: a reviewer call always has a wall-clock cap; past the stage's deadline none starts (#2660)", () => {
  // exec treats a timeout of 0 as no timer: a call started with nothing left would run until the job itself is cut.
  assert.equal(reviewCallTimeout(0), null);
  assert.equal(reviewCallTimeout(59_999), null);
  assert.equal(reviewCallTimeout(60_000), 60_000);
  assert.equal(reviewCallTimeout(10 * 60_000), 10 * 60_000);
  assert.equal(reviewCallTimeout(3 * 60 * 60_000), 45 * 60_000);
});

test("review: a missed pass reruns once on every harness; with no review from either call the stage has no answer to post (#2649)", () => {
  const reviewOf = (rec) => reviewOfValue(rec.structured);
  const crash = { ok: false, exitCode: 101, signal: null, finalText: "" };
  const good = { ok: true, exitCode: 0, structured: { acceptance: [{ entry: "A", met: true }], comments: [] } };
  const prose = { ok: true, exitCode: 0, finalText: "it looks fine", structured: null };
  const judgedNone = { ok: true, exitCode: 0, structured: { comments: [{ path: "a", line: 1, body: "x" }] } };
  // The rerun: Claude's fallback reviewer where the harness has one, else the same model and effort (Codex, Copilot).
  assert.deepEqual(reviewRetry({ model: "gpt-6.1-sol", effort: "high", fallback: null }), { model: "gpt-6.1-sol", effort: "high", label: "review-retry" });
  assert.deepEqual(reviewRetry({ model: "claude-fable-5-2", effort: "", fallback: { model: "claude-opus-5-5", effort: "xhigh" } }), { model: "claude-opus-5-5", effort: "xhigh", label: "review-fallback" });
  // A crash whose stream held a JSON answer is still no review: the call did not finish.
  assert.equal(reviewProduced({ ...crash, structured: good.structured }, reviewOf(good)), false);
  assert.equal(reviewProduced(good, reviewOf(good)), true);
  assert.equal(reviewProduced(prose, reviewOf(prose)), false);
  // What goes up: the rerun's review, else the first pass's, else nothing (the stage Blocks, nothing is posted).
  assert.equal(reviewAnswer(crash, good, reviewOf), good);
  assert.equal(reviewAnswer(judgedNone, crash, reviewOf), judgedNone, "a pass that ran but judged nothing, then a crashed rerun: the first pass's answer");
  assert.equal(reviewAnswer(crash, crash, reviewOf), null);
  assert.equal(reviewAnswer(crash, prose, reviewOf), null);
  assert.equal(reviewAnswer(prose, { ...crash, timedOut: true }, reviewOf), null);
  assert.equal(reviewAnswer(good, null, reviewOf), good, "no rerun: the first pass's review");
  assert.equal(reviewAnswer(crash, null, reviewOf), null, "no rerun ran (the cap): still no review");
  // The Blocked reason and the log name a crash as a crash, apart from a pass that ran and found nothing.
  assert.equal(noReviewReason([crash, { ...crash, signal: "SIGSEGV", exitCode: null }], reviewOf), "the reviewer produced no review (a crash (exit 101), then a crash (signal SIGSEGV)), so nothing was posted and the PR does not merge");
  assert.equal(noReviewReason([prose, { ok: false, timedOut: true }], reviewOf), "the reviewer produced no review (an answer with no findings JSON, then the time cap), so nothing was posted and the PR does not merge");
  assert.deepEqual([{ ok: false, budgetExceeded: true }, { ok: false, idle: true }, { ok: false, stopped: true }, good].map((r) => reviewCallEnd(r, reviewOf(r))), ["the dollar cap", "a hang (no output and no progress; killed)", "a stop by Pendulum", "a review"]);
});

test("review: an entry judged deferred gets no comment only when Pendulum deferred it from the plan ledger; elsewhere it is not met (#157, #852)", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const entries = [{ id: "A", text: "a" }, { id: "B", text: "b" }];
  const review = reviewOfValue(JSON.parse('{"acceptance": [{"entry": "A", "met": false, "deferred": true, "path": "src/a.ts", "line": 3, "evidence": "Undone: a later part"}, {"entry": "B", "met": false, "path": "src/new.ts", "line": 2, "evidence": "claimed, not done"}], "comments": []}'));
  assert.equal(review.acceptance[0].deferred, true);
  assert.equal("deferred" in review.acceptance[1], false);
  const part = reviewPost({ issue: 7, review, diff, entries, deferred: ["A"] });
  assert.deepEqual(part.comments.map((c) => c.body), [`${findingLine({ entry: "B" })}\nacceptance B: not met. claimed, not done`]);
  assert.match(part.body, /\n- A: deferred to a later part \(Undone: a later part\)\n- B: not met \(claimed, not done\)$/);
  // The last part, a one-PR Objective, or an entry a claimed item serves: a deferred judgment is not honoured.
  assert.equal(reviewPost({ issue: 7, review, diff, entries, deferred: ["B"] }).comments.length, 2);
  const whole = reviewPost({ issue: 7, review, diff, entries });
  assert.deepEqual(whole.comments.map((c) => c.body), [`${findingLine({ entry: "A" })}\nacceptance A: not met. Undone: a later part`, `${findingLine({ entry: "B" })}\nacceptance B: not met. claimed, not done`]);
  assert.match(whole.body, /\n- A: not met \(Undone: a later part\)\n/);
  // Every entry deferred on a part: nothing to answer, the judgments still on record.
  const allDeferred = reviewPost({ issue: 7, review: { comments: [], acceptance: [{ entry: "A", met: false, deferred: true, evidence: "later" }] }, diff, entries: [{ id: "A", text: "a" }], deferred: ["A"] });
  assert.equal(allDeferred.placeholder, true);
  assert.deepEqual(allDeferred.unjudged, []);
});

test("#708: a pass with nothing line-tied posts no line comment; the body says No findings once, at the top", () => {
  const diff = readFileSync(join(import.meta.dirname, "fixtures", "sample.diff"), "utf8");
  const post = reviewPost({ issue: 7, review: { comments: [], acceptance: [{ entry: "A", met: true, evidence: "ok" }] }, diff, entries: [{ id: "A", text: "a" }] });
  assert.deepEqual([post.placeholder, post.comments], [true, []], "no placeholder line comment pinned to the first line the diff shows");
  assert.equal(post.body, ["<!-- pendulum:7:review -->", "No findings.", "", "Acceptance as the reviewer judged it:", "- A: met (ok)"].join("\n"));
  assert.ok(!isPlaceholder(post.body), "plain text, no marker: nothing in the body reads as a finding");
});

test("markers follow the 0.5 idempotent shape lane 1 adopted", () => {
  assert.equal(marker(811, "plan"), "<!-- pendulum:811:plan -->");
  assert.equal(marker(811, "blocked", "work"), "<!-- pendulum:811:blocked:work -->");
});

test("inputs: flag, then with:, then workflow env, then default; booleans and lists", () => {
  const env = { PENDULUM_INPUT_MAX_USD: "", PENDULUM_MAX_USD: "12", PENDULUM_INPUT_HARNESS: "codex", PENDULUM_VALIDATION: "a, b\nc", PENDULUM_AUTO_MERGE: "false", GITHUB_REPOSITORY: "o/r" };
  assert.equal(input("max_usd", { env }), "12", "empty with: falls through to the env block");
  assert.equal(input("harness", { env }), "codex");
  assert.equal(input("harness", { env, args: { harness: "claude" } }), "claude");
  assert.equal(input("timeout_minutes", { env }), "240");
  const r = resolveInputs({ env, args: parseArgs(["--issue", "5", "--notify=@kirk", "--dry-run"]) });
  assert.equal(r.maxUsd, 12);
  assert.equal(r.autoMerge, false);
  assert.deepEqual(r.validation, ["a", "b", "c"]);
  assert.equal(r.issue, 5);
  assert.equal(r.notify, "kirk");
  assert.equal(r.repo, "o/r");
  assert.equal(r.model, "gpt-6.3-astra", "an empty model takes the harness default");
  assert.equal(r.reviewerModel, "gpt-6.3-astra", "reviewer_model defaults to the harness's reviewer default");
  const c = resolveInputs({ env: { GITHUB_REPOSITORY: "o/r" }, args: {} });
  assert.deepEqual([c.model, c.subagentModel, c.reviewerModel], ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"], "Claude: Opus worker, Sonnet implementers, Fable reviewer");
  assert.deepEqual(c.reviewerFallback, { model: "claude-opus-5-6", effort: "xhigh" });
  assert.equal(c.effort, "medium", "the worker's effort is pinned to the harness default, not left to the CLI");
});

test("App JWT is RS256 with iss, iat and exp; a flattened PEM is restored", () => {
  const { generateKeyPairSync } = globalThis.process.getBuiltinModule("node:crypto");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" });
  const flat = pem.replace(/\n/g, " ");
  assert.equal(normalizePem(flat).split("\n").length > 3, true);
  const jwt = appJwt("12345", flat, 1_700_000_000);
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(p, "base64url")), { iat: 1_700_000_000 - 30, exp: 1_700_000_000 + 540, iss: "12345" });
  assert.ok(s.length > 300);
});

test("evaluateChecks: required checks from a head's check-runs, latest run per name, missing is not red", async () => {
  const { evaluateChecks } = await import("../scripts/lib/logic.mjs");
  const runs = [
    { id: 1, name: "quality", status: "completed", conclusion: "failure", started_at: "2026-11-05T01:00:00Z" },
    { id: 2, name: "quality", status: "completed", conclusion: "success", started_at: "2026-11-05T02:00:00Z" },
    { id: 3, name: "tests", status: "in_progress", conclusion: null, started_at: "2026-11-05T02:00:00Z" },
  ];
  assert.deepEqual(evaluateChecks(["quality"], runs), { done: true, green: true, missing: [], failed: [], pending: [] });
  assert.deepEqual(evaluateChecks(["quality", "tests"], runs), { done: false, green: false, missing: [], failed: [], pending: ["tests"] });
  assert.deepEqual(evaluateChecks(["quality", "lint"], runs), { done: false, green: false, missing: ["lint"], failed: [], pending: [] });
  assert.deepEqual(evaluateChecks(["quality"], [runs[0]]), { done: true, green: false, missing: [], failed: [{ name: "quality", conclusion: "failure", id: 1 }], pending: [] });
  assert.deepEqual(evaluateChecks([], []), { done: true, green: true, missing: [], failed: [], pending: [] });
});

test("evaluateChecks: a check run GitHub lists in_progress with its conclusion set is finished with that conclusion; the newest run decides in any order", async () => {
  const { evaluateChecks, latestByName, latestRuns } = await import("../scripts/lib/logic.mjs");
  // A real CI run's check run, as GitHub's check-runs list gave it.
  const stale = { id: 501, name: "wgsl", status: "in_progress", conclusion: "success", started_at: "2026-12-16T02:36:05Z", completed_at: "2026-12-16T02:36:12Z" };
  assert.deepEqual(evaluateChecks(["wgsl"], [stale]), { done: true, green: true, missing: [], failed: [], pending: [] });
  assert.deepEqual(evaluateChecks(["wgsl"], [{ ...stale, conclusion: "failure" }]).failed, [{ name: "wgsl", conclusion: "failure", id: 501 }]);
  assert.equal(latestRuns([stale])[0].status, "completed");
  // A re-run's newer check run decides, whichever order GitHub lists them in: running, then red.
  const rerun = { id: 640, name: "wgsl", status: "in_progress", conclusion: null, started_at: "2026-12-16T04:00:00Z", completed_at: null };
  for (const runs of [[stale, rerun], [rerun, stale]]) {
    assert.deepEqual(evaluateChecks(["wgsl"], runs).pending, ["wgsl"]);
    assert.deepEqual(evaluateChecks(["wgsl"], runs.map((r) => (r === rerun ? { ...r, status: "completed", conclusion: "failure" } : r))).failed.map((f) => f.id), [640]);
  }
  // The later start decides, the higher id only on the same start, in either order.
  const early = { id: 9, name: "unit", status: "completed", conclusion: "failure", started_at: "2026-12-16T02:00:00Z" };
  const late = { id: 5, name: "unit", status: "completed", conclusion: "success", started_at: "2026-12-16T03:00:00Z" };
  for (const runs of [[early, late], [late, early]]) assert.equal(latestByName(runs).get("unit").id, 5);
  const tie = { ...late, id: 6, conclusion: "failure" };
  for (const runs of [[late, tie], [tie, late]]) assert.equal(latestByName(runs).get("unit").id, 6);
  // A re-requested run queued with no start yet is newer than any started one: the old result never stands in for it.
  const queued = { id: 4, name: "unit", status: "queued", conclusion: null, started_at: null };
  for (const runs of [[late, queued], [queued, late]]) assert.deepEqual(evaluateChecks(["unit"], runs).pending, ["unit"]);
});

test("runHarness: a Codex pass whose stdout another process in the chain made non-blocking does not die on EAGAIN (#2649)", async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { runHarness } = await import("../scripts/lib/harness.mjs");
  // A stand-in for srt + Codex: a Node launcher that touches its own process.stdout (Node then makes a pipe or socket
  // stdout non-blocking, and the open file is shared with the child it started), and a child that writes a 4 MB event
  // stream synchronously and dies the way Codex's println! does when a write returns EAGAIN.
  const writer = `
const fs = require("node:fs");
const put = (o) => { const b = Buffer.from(JSON.stringify(o) + "\\n"); let at = 0; while (at < b.length) { try { at += fs.writeSync(1, b, at); } catch (e) { if (e.code !== "EAGAIN") throw e; fs.writeSync(2, "failed printing to stdout: Resource temporarily unavailable (os error 11)\\n"); process.exit(101); } } };
put({ type: "thread.started", thread_id: "t1" });
setTimeout(() => {
  for (let i = 0; i < 1000; i++) put({ type: "item.completed", item: { type: "command_execution", aggregated_output: "x".repeat(4000) } });
  put({ type: "item.completed", item: { type: "agent_message", text: '{"comments": []}' } });
  put({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
}, 200);`;
  const bin = mkdtempSync(join(tmpdir(), "pendulum-eagain-"));
  // After the spawn, as srt does: libuv makes a child's inherited stdio blocking again when it starts it.
  writeFileSync(join(bin, "codex"), `#!${process.execPath}\nrequire("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: "inherit" }).on("exit", (c) => process.exit(c ?? 1));\nsetTimeout(() => process.stdout, 50);\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    // Pendulum busy for a second after the first line (posting progress, a slow disk): the stream backs up meanwhile.
    const busy = new Int32Array(new SharedArrayBuffer(4));
    let first = true;
    const onLine = () => {
      if (first) Atomics.wait(busy, 0, 0, 1000);
      first = false;
    };
    const rec = await runHarness({ harness: "codex", model: "gpt-6.1-sol", prompt: "p", maxUsd: 0, cwd: bin, env: { HOME: process.env.HOME, PATH: process.env.PATH }, timeoutMs: 60_000, label: "review", onLine });
    assert.equal(rec.exitCode, 0, rec.stderrTail);
    assert.deepEqual([rec.ok, rec.turns, rec.finalText, /os error 11/.test(rec.stderrTail)], [true, 1, '{"comments": []}', false]);
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
});

test("exec: a caller's AbortSignal stops the child, as the time cap does, and the result says stopped", async () => {
  const { exec } = await import("../scripts/lib/proc.mjs");
  const stop = new AbortController();
  const started = Date.now();
  const r = await exec(process.execPath, ["-e", "console.log('plan'); setTimeout(() => {}, 60000)"], { signal: stop.signal, onLine: () => stop.abort() });
  assert.deepEqual([r.stopped, r.timedOut, r.idle, !!r.signal], [true, false, false, true]);
  assert.ok(Date.now() - started < 10_000, "stopped at once, not at the child's end");
  const before = new AbortController();
  before.abort();
  assert.equal((await exec(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { signal: before.signal })).stopped, true, "aborted before it starts");
  const free = await exec(process.execPath, ["-e", "console.log('ok')"], { signal: new AbortController().signal });
  assert.deepEqual([free.code, free.stopped], [0, false], "control: never aborted");
  for (const g of [true]) assert.equal((await exec(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { signal: AbortSignal.timeout(200), group: g })).stopped, true, "a process group too");
});

test("decideExit: a refused or rejected push always Blocks with its reason, PR or not", () => {
  const harness = { ok: true, died: 0 };
  assert.equal(decideExit({ harness, pr: null, commits: 3, pushRejected: "push rejected: ! [remote rejected] pendulum/808 (cannot lock ref)" }).reason, "push rejected: ! [remote rejected] pendulum/808 (cannot lock ref)");
  assert.deepEqual(decideExit({ harness, pr: pr(), commits: 3, validation: { passes: 1, green: true }, pushRejected: "touched protected path .github/x.yml" }), { exit: "blocked", reason: "push refused: touched protected path .github/x.yml", cause: "work" });
  assert.equal(decideExit({ harness, pr: null, commits: 3 }).reason, "no PR could be opened for the branch");
});

test("updateBranchHead: only GitHub's signed update-branch merge of the recorded head is accepted without another review", async () => {
  const { updateBranchHead } = await import("../scripts/lib/logic.mjs");
  const recorded = "a".repeat(40);
  const merge = { parents: [{ sha: recorded }, { sha: "b".repeat(40) }], committer: { login: "web-flow" }, commit: { verification: { verified: true } } };
  assert.equal(updateBranchHead(merge, recorded, true), true);
  assert.equal(updateBranchHead(merge, recorded, false), false, "the second parent is not on the default branch");
  assert.equal(updateBranchHead({ ...merge, commit: { verification: { verified: false } } }, recorded, true), false, "unsigned: the parent shape alone proves nothing");
  assert.equal(updateBranchHead({ ...merge, committer: { login: "someone" } }, recorded, true), false, "signed by someone else's key");
  assert.equal(updateBranchHead({ ...merge, parents: [{ sha: "c".repeat(40) }, { sha: "b".repeat(40) }] }, recorded, true), false, "not a merge on top of the recorded head");
  assert.equal(updateBranchHead({ ...merge, parents: [{ sha: recorded }] }, recorded, true), false, "a plain commit on top");
});

test("costByPhase: each harness run's cost by label on the exit line", async () => {
  const { costByPhase } = await import("../scripts/lib/logic.mjs");
  assert.equal(costByPhase([{ label: "work-1", usd: 7.9 }, { label: "validation-fix-1", usd: 0.543 }]), " (work-1 7.90, validation-fix-1 0.54)");
  assert.equal(costByPhase([{ label: "work-1", usd: 7.9 }]), "");
  assert.equal(costByPhase([{ label: "work-1", usd: null }, { label: "exit", usd: 0.1 }]), " (work-1 unknown, exit 0.10)", "a pass of unknown cost is named, never left out");
  assert.equal(costByPhase([{ label: "work-1", usd: 0, noRun: true }, { label: "exit", usd: 0.1 }]), "", "a pass that never ran is none");
});

test("#965: a Git LFS refusal is the quota by the batch API's status and object codes, else the decision model's sure verdict on its message", async () => {
  const { lfsJudged, lfsQuotaOf } = await import("../scripts/lib/lfs.mjs");
  // GitHub's batch answers as plain values: the spec's quota statuses, on the batch or an object, whatever the words.
  assert.equal(lfsQuotaOf(507, { message: "reworded" }), true);
  assert.equal(lfsQuotaOf(200, { objects: [{ oid: "a", error: { code: 509, message: "reworded" } }] }), true);
  assert.equal(lfsQuotaOf(200, { objects: [{ oid: "a", actions: {} }] }), false);
  // A 403 with only its message names no cause: the decision model's verdict decides, at the floor or not at all.
  assert.equal(lfsQuotaOf(403, { message: "This repository is over its data quota." }), null);
  assert.equal(lfsJudged({ verdict: "quota", confidence: 0.9 }, 0.7), true);
  assert.equal(lfsJudged({ verdict: "quota", confidence: 0.5 }, 0.7), false);
});

test("#965: a refusal of the Git LFS batch API stays a Git LFS one when the decision model is off, fails or is unsure", async () => {
  const { lfsRefusal } = await import("../scripts/lib/lfs.mjs");
  const answer = { status: 403, body: { message: "This repository is over its data quota." }, message: "This repository is over its data quota." };
  assert.deepEqual(await lfsRefusal(answer, null), { refused: true, quota: false, said: `: ${answer.message}` });
  assert.equal((await lfsRefusal(answer, async () => Promise.reject(new Error("vendor")))).refused, true);
  assert.equal((await lfsRefusal(answer, async () => true)).quota, true);
  // No answer from the API, or a batch it accepted: no Git LFS refusal of its own.
  assert.equal((await lfsRefusal(null, null)).refused, false);
});

test("Git LFS: a quota refusal is named and Blocks even with a PR open; the endpoint follows the remote", async () => {
  const { lfsEndpoint } = await import("../scripts/lib/lfs.mjs");
  const reason = "Git LFS refused the upload (quota or storage): This repository is over its data quota.";
  assert.deepEqual(decideExit({ harness: { ok: true }, pr: pr(), commits: 2, validation: { passes: 1, green: true }, pushRejected: reason, lfsRefused: true, lfsQuota: true }), { exit: "blocked", reason, cause: "provider-quota" });
  // Any other Git LFS refusal (the local cap, a missing endpoint, pointers) is a setup gap.
  assert.equal(decideExit({ harness: { ok: true }, pr: pr(), commits: 2, pushRejected: "the remote has no https Git LFS endpoint to pin the media upload to", lfsRefused: true }).cause, "setup");
  assert.match(decideExit({ harness: { ok: true }, pr: pr(), commits: 2, lfsPlain: ["a.glb"] }).reason, /plain git blobs .*: a\.glb$/);
  assert.equal(lfsEndpoint("https://github.com/o/r"), "https://github.com/o/r.git/info/lfs");
  assert.equal(lfsEndpoint("https://github.com/o/r.git\n"), "https://github.com/o/r.git/info/lfs");
  assert.equal(lfsEndpoint("git@github.com:o/r.git"), null);
});

test("Git LFS: token for github.com only, endpoint over .lfsconfig, every object since the base counted once against the local cap", async () => {
  const { configureGit } = await import("../scripts/lib/session.mjs");
  const { openOutbox } = await import("../scripts/lib/outbox.mjs");
  const { POINTER_HEAD, lfsEndpoint, lfsPinArgs, lfsPinEnv, lfsVersion } = await import("../scripts/lib/lfs.mjs");
  const { scrubbedEnv } = await import("../scripts/lib/harness.mjs");
  const { createHash, randomBytes } = await import("node:crypto");
  const { mkdirSync, mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { execFileSync, spawnSync } = await import("node:child_process");
  const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "PENDULUM_LOCAL", "PENDULUM_LOCAL_MEDIA_MAX_MB", "GH_TOKEN"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GH_TOKEN: "not-a-real-token" });
  try {
    const root = mkdtempSync(join(tmpdir(), "pendulum-lfspush-"));
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const run = (...a) => execFileSync("git", ["-C", work, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, work]);
    writeFileSync(join(work, ".gitattributes"), "assets/** filter=lfs diff=lfs merge=lfs -text\n");
    run("add", ".gitattributes");
    run("commit", "-q", "-m", "base");
    run("push", "-q", "origin", "HEAD:main");
    await configureGit(work, { login: "t", protectedList: [] });
    // The clone's own config holds no helper: whatever runs there (the harness, a repository's command) gets no token.
    const fill = (host, env = {}) => spawnSync("git", ["-C", work, "credential", "fill"], { input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", ...env } });
    assert.doesNotMatch(fill("github.com").stdout, /password=/);
    // Pendulum's own git gets the token by env config, for GitHub only: not the LFS storage host, not one a planted
    // .lfsconfig names; and scrubbedEnv takes it all away from every child.
    const { credentialEnv } = await import("../scripts/lib/outbox.mjs");
    const { addGitConfig } = await import("../scripts/lib/session.mjs");
    const own = addGitConfig(lfsPinEnv("https://github.com/o/r.git"), credentialEnv("not-a-real-token"));
    const pendulumEnv = { ...lfsPinEnv("https://github.com/o/r.git"), ...own };
    assert.match(fill("github.com", pendulumEnv).stdout, /password=not-a-real-token/);
    for (const host of ["github-cloud.s3.amazonaws.com", "example.invalid"]) assert.doesNotMatch(fill(host, pendulumEnv).stdout, /password=/, host);
    assert.deepEqual(scrubbedEnv({ PATH: "/bin", ...pendulumEnv }), { PATH: "/bin" });
    // Command-line and env config outrank .lfsconfig for every key that picks the endpoint.
    const endpoint = lfsEndpoint("https://github.com/o/r.git");
    // The rest needs git-lfs (GitHub's runners have it).
    if (!(await lfsVersion())) return;
    writeFileSync(join(work, ".lfsconfig"), '[lfs]\n\turl = https://example.invalid/lfs\n\tpushurl = https://example.invalid/lfs\n[remote "origin"]\n\tlfsurl = https://example.invalid/lfs\n');
    assert.match(run(...lfsPinArgs("https://github.com/o/r.git"), "lfs", "env"), new RegExp(`^Endpoint=${endpoint} `, "m"));
    assert.match(execFileSync("git", ["-C", work, "lfs", "env"], { encoding: "utf8", env: { ...process.env, ...lfsPinEnv("https://github.com/o/r.git") } }), new RegExp(`^Endpoint=${endpoint} `, "m"));
    assert.match(run("lfs", "env"), /^Endpoint=https:\/\/example\.invalid\/lfs /m, "unpinned, .lfsconfig would redirect it");
    // The media a local push uploads: every object since the default branch's merge-base on origin, by git-lfs's own
    // parser (legacy pointer versions too), each once, whatever refs/remotes/origin/* say.
    run("checkout", "-q", "-b", "pendulum/1");
    mkdirSync(join(work, "assets"));
    const store = (bytes) => {
      const oid = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4)), { recursive: true });
      writeFileSync(join(work, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid), bytes);
      return oid;
    };
    const a = store(randomBytes(150_000));
    const b = store(randomBytes(50_000));
    writeFileSync(join(work, "assets", "a.glb"), `${POINTER_HEAD}\noid sha256:${a}\nsize 150000\n`);
    writeFileSync(join(work, "assets", "copy.glb"), `${POINTER_HEAD}\noid sha256:${a}\nsize 150000\n`);
    writeFileSync(join(work, "assets", "old.glb"), `version https://hawser.github.com/spec/v1\noid sha256:${b}\nsize 50000\n`);
    run("add", "assets");
    run("commit", "-q", "--no-verify", "-m", "media");
    // Over the cap (the legacy pointer counted, the copy once), Pendulum's push Blocks with its reason and sends nothing.
    Object.assign(process.env, { PENDULUM_LOCAL_MEDIA_MAX_MB: "0.15" });
    const box = await openOutbox({ branch: "pendulum/1", defaultBranch: "main", checkout: work, remote: origin, local: true, base: root });
    assert.equal(await box.push(), false);
    assert.equal(box.lfsRefused, true);
    assert.match(box.error, /^the branch's Git LFS media is 0\.2 MB \(2 object\(s\)\), over the local limit of 0\.15 MB \(PENDULUM_LOCAL_MEDIA_MAX_MB\)$/);
    assert.equal(decideExit({ harness: { ok: true }, pr: pr(), commits: 1, pushRejected: box.error, lfsRefused: true }).reason, box.error);
    assert.equal(box.errorKind, "", "the local media cap is no quota of GitHub's");
    assert.throws(() => execFileSync("git", ["-C", origin, "rev-parse", "--verify", "pendulum/1"], { stdio: "ignore" }), "nothing reached origin");
    // The pin is Pendulum's own: no sandboxed child or harness gets it.
    const scrubbed = scrubbedEnv({ ...lfsPinEnv("https://github.com/o/r.git"), PENDULUM_LFS_PIN: "1", PATH: "/bin" });
    assert.deepEqual(scrubbed, { PATH: "/bin" });
  } finally {
    for (const k of keys) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

test("exec group: a run's processes are killed when it ends, one that left the group (setsid) included", async (t) => {
  if (process.platform !== "linux") return t.skip("reads /proc");
  const { exec } = await import("../scripts/lib/proc.mjs");
  const { mkdtempSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "pendulum-group-"));
  const r = await exec("sh", ["-c", `sleep 300 & echo $! > ${dir}/a; setsid sh -c 'sleep 300 & echo $! > ${dir}/b; wait' & sleep 0.5; echo done`], { group: true });
  assert.equal(r.stdout.trim(), "done");
  await new Promise((res) => setTimeout(res, 200));
  for (const f of ["a", "b"]) {
    const pid = Number(readFileSync(join(dir, f), "utf8"));
    assert.equal(existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8")), false, `${f} (${pid}) still runs`);
  }
});

test("a Question raised in review is answered during the run only by a writer's new decision and a person's ready mark together", async () => {
  const { answerDuring } = await import("../scripts/lib/logic.mjs");
  const startedAt = Date.parse("2026-11-08T10:00:00Z");
  const readAt = Date.parse("2026-11-08T10:02:00Z");
  const decision = (author, seen) => ({ author, key: `comment:${seen}`, at: "2026-11-08T09:00:00Z", seen });
  const ready = (login, type, at) => ({ event: "ready_for_review", actor: { login, type }, created_at: at });
  const writers = new Set(["kirk"]);
  const base = { writers, readAt, startedAt, self: "pendulum-app[bot]" };
  const answer = [decision("Kirk", "2026-11-08T10:05:00Z")];
  const marked = [ready("kirk", "User", "2026-11-08T10:07:00Z")];
  assert.equal(answerDuring({ ...base, unread: answer, events: marked }), "kirk marked the PR ready and 1 maintainer decision(s) arrived during the review");
  assert.equal(answerDuring({ ...base, unread: [decision("stranger", "2026-11-08T10:05:00Z")], events: marked }), "", "a non-writer's comment and a ready mark: the Question stands");
  assert.equal(answerDuring({ ...base, unread: [], events: marked }), "", "a ready mark alone: the Question stands");
  assert.equal(answerDuring({ ...base, unread: answer, events: [] }), "", "a decision alone: the Question stands, the comment stays unread");
  assert.equal(answerDuring({ ...base, unread: [decision("kirk", "2026-11-08T10:01:00Z")], events: marked }), "", "posted before the job read the decisions");
  assert.equal(answerDuring({ ...base, unread: answer, events: [ready("kirk", "User", "2026-11-08T09:59:00Z")] }), "", "a ready mark before the run");
  assert.equal(answerDuring({ ...base, unread: answer, events: [ready("pendulum-app[bot]", "Bot", "2026-11-08T10:07:00Z")] }), "", "Pendulum's own ready mark on Actions");
  assert.equal(answerDuring({ ...base, self: "kirk", unread: answer, events: marked }), "", "local mode: Pendulum marks ready as the developer's login");
  assert.equal(answerDuring({ ...base, self: "someone-else", local: true, unread: answer, events: marked }), "", "local mode keeps the Question: serve runs a ready mark only while the issue is a Question");
});

test("capReached: a job's max_usd is spent at or past it; no cap when max_usd is 0; runs of unknown cost add nothing", () => {
  const runs = [{ usd: 20 }, { usd: null }, { usd: 4.5 }];
  assert.equal(capReached(25, runs), false);
  assert.equal(capReached(24.5, runs), true, "at the cap is spent: the review job starts no further run");
  assert.equal(capReached(10, runs), true);
  assert.equal(capReached(0, runs), false, "max_usd 0 is no cap");
  assert.equal(capReached(25, []), false);
});

test("fix-pass scope: toolchain, lockfile and CI files outside the plan and the red are refused; everything else passes", () => {
  for (const p of ["package-lock.json", "web/pnpm-lock.yaml", ".nvmrc", "rust-toolchain.toml", ".gitlab-ci.yml", ".circleci/config.yml", "Dockerfile", "docker/api.Dockerfile", ".devcontainer/devcontainer.json", "gradle/wrapper/gradle-wrapper.properties", ".husky/pre-commit"]) assert.equal(toolchainFile(p), true, p);
  for (const p of ["src/app.ts", "package.json", "README.md", "docs/toolchain.md", "Dockerfiles/readme.md", "scripts/setup.sh", "src/mytoolchainutil/x.ts"]) assert.equal(toolchainFile(p), false, p);
  // The incident shape: a fix for an unrelated red edits the toolchain download step and the pins. The download step is
  // toolchain by the repository's `toolchain_paths` setting, not by its name.
  const paths = ["scripts/fetch-toolchain.sh"];
  const changed = ["src/parse.ts", "scripts/fetch-toolchain.sh", ".nvmrc", "package-lock.json"];
  // plan.json's `files` and the answered comments' files (GitHub's `path`): the fence's `scoped`.
  const scoped = ["src/parse.ts", "test/parse.test.ts"];
  assert.deepEqual(fixScopeRefused(changed, { prior: ["src/parse.ts"], scoped, paths }), ["scripts/fetch-toolchain.sh", ".nvmrc", "package-lock.json"]);
  // In scope: changed before the fix passes; scoped; a lockfile beside its own manifest in scope.
  assert.deepEqual(fixScopeRefused(changed, { prior: ["src/parse.ts", ".nvmrc"], scoped, paths }), ["scripts/fetch-toolchain.sh", "package-lock.json"]);
  assert.deepEqual(fixScopeRefused(changed, { prior: ["package.json"], scoped: ["scripts/fetch-toolchain.sh"], paths }), [".nvmrc"]);
  assert.deepEqual(fixScopeRefused(["web/package-lock.json"], { prior: ["web/package.json"] }), []);
  assert.deepEqual(fixScopeRefused(["web/package-lock.json"], { prior: ["api/package.json"] }), ["web/package-lock.json"]);
  assert.deepEqual(fixScopeRefused(["web/package-lock.json"], { scoped: ["web/package.json"] }), []);
  // A fix pass that adds a dependency changes the manifest (not toolchain) and its own lockfile beside it: in scope, per ecosystem.
  for (const [manifest, lock] of [["package.json", "package-lock.json"], ["package.json", "pnpm-lock.yaml"], ["package.json", "yarn.lock"], ["pyproject.toml", "uv.lock"], ["pyproject.toml", "poetry.lock"], ["Cargo.toml", "Cargo.lock"]]) {
    for (const dir of ["", "services/api/"]) {
      assert.deepEqual(fixScopeRefused([`${dir}${manifest}`, `${dir}${lock}`, "src/parse.ts"], { prior: ["src/parse.ts"], scoped }), [], `${dir}${manifest} with ${dir}${lock}`);
      // The lockfile alone, its manifest neither changed nor named: refused, as before.
      assert.deepEqual(fixScopeRefused([`${dir}${lock}`, "src/parse.ts"], { prior: ["src/parse.ts"], scoped }), [`${dir}${lock}`], `${dir}${lock} alone`);
    }
  }
  // Only that pair: another ecosystem's lockfile, or the manifest's lockfile in another directory, stays out.
  assert.deepEqual(fixScopeRefused(["package.json", "Cargo.lock", "uv.lock"], { scoped }), ["Cargo.lock", "uv.lock"]);
  assert.deepEqual(fixScopeRefused(["pyproject.toml", "package-lock.json", "Cargo.lock"], { scoped }), ["package-lock.json", "Cargo.lock"]);
  assert.deepEqual(fixScopeRefused(["Cargo.toml", "poetry.lock", "yarn.lock"], { scoped }), ["poetry.lock", "yarn.lock"]);
  assert.deepEqual(fixScopeRefused(["web/package.json", "package-lock.json", "api/package-lock.json"], { scoped }), ["package-lock.json", "api/package-lock.json"]);
  assert.deepEqual(fixScopeRefused(["Cargo.lock"], { prior: ["package.json"], scoped: ["package.json"] }), ["Cargo.lock"]);
  // The pair brings in the lockfile only, never a pin beside it.
  assert.deepEqual(fixScopeRefused(["package.json", "package-lock.json", ".nvmrc", ".npmrc"], { scoped }), [".nvmrc", ".npmrc"]);
  // The repository's own setup and install commands name its setup scripts: toolchain, unless the scope names them.
  // Every argument word is a path to match (one naming no file matches nothing); absolute paths, ~, URLs and .. are none.
  assert.deepEqual(commandPaths(`bash scripts/setup.sh && FOO=1 sh "./tools/install-deps.sh" --dir=vendor/x; curl -fsSL https://x.test/a.sh | sh; source ~/.env; ../up.sh; make setup`), ["scripts/setup.sh", "tools/install-deps.sh", "vendor/x"]);
  assert.deepEqual(setupPaths({ setup: "./scripts/setup.sh", install: "auto" }).paths, ["scripts/setup.sh"]);
  assert.deepEqual(commandPaths("sh configure; bash -e bootstrap; bash -c run.sh; python -m tools.gen"), ["configure", "bootstrap", "run.sh", "tools.gen"], "an interpreter's script operand is a path; every path-looking word of the text too");
  assert.ok(setupPaths({ setup: "python -m tools.gen" }).paths.includes("tools/gen.py"), "the files a module runs are toolchain");
  assert.deepEqual(setupPaths({ setup: "", install: "bash tools/install-deps.sh" }).paths, ["tools/install-deps.sh"]);
  assert.deepEqual(setupPaths({ setup: "", install: "none" }), { paths: [], named: [], scripts: [], unresolved: [] });
  // A dependency list the install command reads is not toolchain: a fix pass that adds a dependency may change it.
  assert.deepEqual(setupPaths({ install: "pip install -r requirements.txt" }).paths, []);
  assert.deepEqual(setupPaths({ install: "pip install -r requirements-dev.txt -c constraints.txt && npm ci --prefix web/package.json" }).paths.filter((p) => /requirements|constraints|package\.json$/.test(p)), []);
  assert.deepEqual(setupPaths({ setup: "bash scripts/setup.sh", install: "poetry install -C api/pyproject.toml && bundle install --gemfile=Gemfile && cargo fetch --locked Cargo.lock" }).paths, ["scripts/setup.sh"]);
  assert.deepEqual(fixScopeRefused(["requirements.txt"], { scoped, extra: setupPaths({ install: "pip install -r requirements.txt" }).paths }), []);
  // The common layouts too: a requirements/ or constraints/ directory, a prefixed name. Other files there stay named.
  assert.deepEqual(setupPaths({ install: "pip install -r requirements/dev.txt -r dev-requirements.txt -c constraints/base.in -r test_requirements.txt" }).paths, []);
  assert.deepEqual(setupPaths({ install: "pip install -r requirements/build.sh -r tools/requirements-gen.py" }).paths, ["requirements/build.sh", "tools/requirements-gen.py"]);
  const extra = setupPaths({ setup: "bash scripts/setup.sh" }).paths;
  assert.deepEqual(fixScopeRefused(["src/parse.ts", "scripts/setup.sh", "scripts/other.sh"], { prior: ["src/parse.ts"], scoped, extra }), ["scripts/setup.sh"]);
  assert.deepEqual(fixScopeRefused(["scripts/setup.sh"], { scoped: ["scripts/setup.sh"], extra }), []);
  assert.deepEqual(fixScopeRefused(["scripts/setup.sh"], { prior: ["scripts/setup.sh"], extra }), []);
  assert.deepEqual(fixScopeRefused(["toolchain/fetch.sh"], { scoped, paths: ["toolchain/"] }), ["toolchain/fetch.sh"]);
  const reason = fixScopeReason(["a/.nvmrc", "b", "c", "d", "e", "f", "g"]);
  assert.match(reason, /^a fix pass changed a\/\.nvmrc, b, c, d, e and 2 more \(toolchain, lockfile or CI configuration\)/);
  assert.deepEqual(decideExit({ harness: { ok: true }, pr: { exists: true, draft: true }, commits: 2, validation: { passes: 1, green: false, scope: reason } }), { exit: "blocked", reason, cause: "work" });
});

test("#963: prose that names a toolchain file puts it in no fix pass's scope; plan.json's `files` do", () => {
  const planJson = JSON.stringify({ items: [{ id: "i1", text: "Bump the engine in .nvmrc and package.json", acceptance: [], files: ["package.json"] }], proofs: [] });
  assert.deepEqual(fixScopeRefused(["package.json", ".nvmrc"], { scoped: planJsonFiles(planJson) }), [".nvmrc"]);
});

test("#414: toolchain by exact lists and the toolchain_paths setting, never by a name guess; the fence check is asked only about what it may let go", () => {
  // No name guess: a `*toolchain*` file or a `toolchain(s)/` directory is toolchain only on the setting.
  for (const p of ["scripts/install-toolchain.sh", "toolchain/fetch.sh", "tools/toolchains/zig.sh", "src/toolchain/x.ts"]) {
    assert.equal(toolchainFile(p), false, `${p}: no guess`);
    assert.deepEqual(fixScopeRefused([p], {}), [], `${p}: a fix pass may change it`);
  }
  const paths = ["toolchain/", "zig.sh", "/scripts/install-toolchain.sh"];
  for (const p of ["toolchain/fetch.sh", "tools/toolchains/zig.sh", "scripts/install-toolchain.sh"]) assert.equal(toolchainFile(p, paths), true, `${p}: on the setting`);
  assert.equal(toolchainFile("src/toolchain/x.ts", paths), false, "a directory matches from the root, as protected_paths do");
  assert.equal(toolchainFile("a/scripts/install-toolchain.sh", paths), false, "a leading / matches at the root only");
  assert.deepEqual(resolveInputs({ env: {} }).toolchainPaths, [], "empty by default: the exact lists only");
  assert.deepEqual(resolveInputs({ env: { PENDULUM_TOOLCHAIN_PATHS: "toolchain/, scripts/zig.sh" } }).toolchainPaths, ["toolchain/", "scripts/zig.sh"]);
  // #970: what the fence check may let go: any toolchain file the plan leaves out, lockfiles, version pins, CI and hooks,
  // containers, wrappers, package-manager configuration and the setting's files alike, with the maintainers' decisions
  // and the red's lead lines as its data.
  for (const p of ["package-lock.json", "web/yarn.lock", "Cargo.lock", "uv.lock", ".nvmrc", ".node-version", ".tool-versions", ".python-version", "rust-toolchain", "rust-toolchain.toml", "global.json", ".ruby-version", ".gitlab-ci.yml", ".circleci/config.yml", "ci/.buildkite/pipeline.yml", ".husky/pre-commit", ".pre-commit-config.yaml", "lefthook.yml", "Jenkinsfile", "Dockerfile", "docker/api.Containerfile", ".devcontainer/devcontainer.json", "gradle/wrapper/gradle-wrapper.properties", ".mvn/wrapper/maven-wrapper.properties", "mise.toml", ".mise.toml", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml"]) assert.equal(fenceDecidable(p), true, p);
  assert.equal(fenceDecidable("toolchain/fetch.sh", { paths }), true, "a toolchain_paths file");
  assert.equal(fenceDecidable("src/app.ts"), false, "not toolchain: nothing to judge");
  assert.equal(fenceDecidable(".nvmrc", { extra: [".nvmrc"] }), false, "a version pin setup names stays refused");
  // #970: with no decider the refusal says only the plan's files let the file in; with one, a comment can too.
  assert.notEqual(fixScopeReason([".nvmrc"], [], [], { checks: false }), fixScopeReason([".nvmrc"], [], [], { checks: true }));
  // Never: a protected path, what setup or install names or runs (with what is under it), the guard's files, a script entry.
  assert.equal(fenceDecidable("yarn.lock", { protectedList: protectedPaths(["/yarn.lock"]) }), false, "a protected path");
  assert.equal(fenceDecidable("tools/yarn.lock", { extra: ["tools/yarn.lock"] }), false, "what setup or install names");
  assert.equal(fenceDecidable("web/package-lock.json", { extra: ["web"] }), false, "under a directory an explicit install names (guardCovers)");
  assert.equal(fenceDecidable("tools/yarn.lock", { guarded: ["tools"] }), false, "what the setup guard covers, under a guarded directory");
  assert.equal(fenceDecidable("package-lock.json", { unknown: ["$SCRIPT"] }), false, "a command that may run a file Pendulum cannot name");
  assert.equal(fenceDecidable("package.json scripts.x/yarn.lock"), false, "a script entry, even one named like a lockfile");
  // Every still-refused file undecided: Pendulum's or the outage's Block; any other among them: the work's.
  const undecided = { cause: "outage", undecided: ["a.lock"], judged: ["a.lock: the decision model (m) gave no answer (unavailable)"] };
  assert.equal(scopeRefusal(["a.lock"], undecided).cause, "outage");
  assert.equal(scopeRefusal(["a.lock", ".npmrc"], undecided).cause, undefined, "a file never asked about makes it the work's");
  // The Block names what the fence check said; its cause is the work's unless it gave no answer.
  const reason = fixScopeReason(["package-lock.json"], [], ["package-lock.json: judged to weaken or sidestep the check at 0.91"]);
  assert.match(reason, /\(toolchain, lockfile or CI configuration\), which neither the plan.s files nor the review comments it answers list; the fence check: package-lock\.json: judged to weaken/);
  const exit = (more) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true }, commits: 2, ...more });
  assert.equal(exit({ validation: { passes: 1, green: false, scope: reason, scopeCause: "outage" } }).cause, "outage");
  assert.equal(exit({ validation: { passes: 1, green: false, scope: reason, scopeCause: "nonsense" } }).cause, "work");
  assert.equal(exit({ pushRejected: reason, pushCause: "pendulum" }).cause, "pendulum");
  assert.equal(exit({ pushRejected: reason }).cause, "work");
});

test("#1348 branchMoved: a lease refused because the branch moved to a head Pendulum did not write is taken, not a Block", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];
  const out = ["To https://github.com/acme/app.git", "!\trefs/heads/incoming:refs/heads/pendulum/7\t[rejected] (stale info)", "Done"];
  assert.equal(branchMoved({ out, branch: "pendulum/7", expected: a, now: b, written: [a] }), true);
  assert.equal(branchMoved({ out, branch: "pendulum/7", expected: a, now: b, written: [a, b] }), false, "a head Pendulum pushed is its own");
  assert.equal(branchMoved({ out: ["!\trefs/heads/incoming:refs/heads/pendulum/7\t[remote rejected] (stale info)"], branch: "pendulum/7", expected: a, now: b }), false, "the remote's refusal, whatever its text");
  assert.equal(branchMoved({ out, branch: "pendulum/7", expected: a, now: a }), false, "GitHub still reads the leased head");
  assert.equal(branchMoved({ out, branch: "pendulum/7", expected: a, now: "" }), false, "a deleted branch");
});

test("pushRefusal: git's status word, git's own reason and the exit code; never the remote's text", () => {
  const remote = ["To https://x-access-token@github.com/acme/app.git", "remote: error: GH013: Repository rule violations found for refs/heads/pendulum/7.", "!\trefs/heads/incoming:refs/heads/pendulum/7\t[remote rejected] (push declined due to repository rule violations)", "Done"];
  const reason = pushRefusal({ branch: "pendulum/7", out: remote, code: 1 });
  assert.equal(reason, "push rejected: GitHub refused refs/heads/pendulum/7 (remote rejected, exit 1); its message is in the job log");
  assert.doesNotMatch(reason, /GH013|rule|github\.com|declined/);
  assert.equal(pushRefusal({ branch: "pendulum/7", out: ["!\trefs/heads/incoming:refs/heads/pendulum/7\t[rejected] (stale info)"], code: 1 }), "push rejected: GitHub refused refs/heads/pendulum/7 (rejected, GitHub's head moved since Pendulum read it, exit 1); its message is in the job log");
  assert.equal(pushRefusal({ branch: "pendulum/7", out: ["!\trefs/heads/incoming:refs/heads/pendulum/7\t[rejected] (non-fast-forward)"], code: 1 }), "push rejected: GitHub refused refs/heads/pendulum/7 (rejected, non-fast-forward, exit 1); its message is in the job log");
  assert.equal(pushRefusal({ branch: "pendulum/7", out: ["fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host"], code: 128 }), "push rejected: GitHub refused refs/heads/pendulum/7 (exit 128); its message is in the job log");
  assert.equal(decideExit({ harness: { ok: true }, pushRejected: reason }).reason, reason);
});

test("#965 workflowScopeRefused: the ref refused, the branch's own workflow change and a token not known to write workflows; never GitHub's reason", () => {
  const out = ["!\trefs/heads/incoming:refs/heads/pendulum/7\t[remote rejected] (reworded by GitHub)"];
  const own = [".github/workflows/ci.yml"];
  const minted = { contents: "write", pull_requests: "write" };
  assert.equal(workflowScopeRefused({ out, branch: "pendulum/7", own, permissions: minted }), true);
  // Refused for another reason (push protection, a ruleset) on a branch only behind a default branch that changed a
  // workflow: no change of its own, so the plain refusal.
  assert.equal(workflowScopeRefused({ out, branch: "pendulum/7", own: [], permissions: minted }), false);
  // A token whose permissions are unknown (a local one, #1911) is claimed as the likely cause; one that may write workflows is not.
  assert.equal(workflowScopeRefused({ out, branch: "pendulum/7", own, permissions: null }), true);
  assert.equal(workflowScopeRefused({ out, branch: "pendulum/7", own, permissions: { ...minted, workflows: "write" } }), false);
});

test("a file named like an Object.prototype key is never read as a lockfile pair", () => {
  for (const name of ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(fixScopeRefused([name], { prior: ["src/parse.ts"], scoped: ["src/parse.ts"], extra: [name] }), [name]);
  }
});

test("hostile member globs are decided in bounded time (pendulum#2618 review)", () => {
  // Member globs come from a file a worker can write; a pattern built to backtrack must not stall the outbox.
  const stars = (n) => `x${"*a".repeat(n)}*b`;
  const deep = Array.from({ length: 30 }, (_, k) => `d${k}`).join("/");
  const cases = [
    [stars(10), `x${"a".repeat(40)}`],
    [stars(14), `x${"a".repeat(40)}`],
    [Array(12).fill("**").join("/") + "/nope", deep],
    [Array(12).fill("**").join("/"), deep],
  ];
  for (const [glob, dir] of cases) {
    const workspaces = workspaceDeclarations("", { "package.json": JSON.stringify({ workspaces: [glob] }) });
    const started = performance.now();
    const refused = fixScopeRefused([`${dir}/package.json`, "package-lock.json"], { workspaces });
    const ms = performance.now() - started;
    assert.ok(ms < 100, `${glob.slice(0, 24)}: ${ms.toFixed(1)} ms`);
    // The star pattern needs a closing b, so it misses; the trailing nope misses; bare ** matches any depth.
    assert.deepEqual(refused, glob.endsWith("**") ? [] : ["package-lock.json"], glob.slice(0, 24));
  }
});


test("#1108: a pass still cut off by its provider after its reruns Blocks as an outage, its runs counted in the reason", () => {
  // What harness.mjs runCutOff leaves on a pass still cut off after its reruns (usage.mjs cutOffStands).
  const outage = { origin: "https://chatgpt.com", code: "retries_exhausted" };
  const stop = (more) => decideExit({ harness: { ok: false, error: "the provider's last word", cutOff: outage, ...more }, pr: pr(), commits: 2, record: { exit: "delivered", reason: "", questions: [] } });
  assert.deepEqual([stop({ lostToOutage: 2 }).exit, stop({ lostToOutage: 2 }).cause], ["blocked", "outage"]);
  assert.notEqual(stop({ lostToOutage: 2 }).reason, stop({}).reason, "three runs read differently from one");
  assert.equal(decideExit({ harness: { ok: false, error: "the provider's last word", cutOff: outage }, pr: null, commits: 0 }).cause, "outage", "as is a cut-off pass that left no commit");
  // Two deaths are the provider's stop only when each was a cut-off; one that died on its own keeps it Pendulum's. Both are named.
  const cut = { error: "the provider's last word", cutOff: outage, lostToOutage: 2 };
  const own = { error: "killed by SIGKILL" };
  assert.equal(stop({ died: 2, deaths: [cut, cut] }).cause, "outage");
  const mixed = stop({ died: 2, deaths: [own, cut] });
  assert.equal(mixed.cause, "pendulum");
  assert.ok(mixed.reason.includes(own.error) && mixed.reason.includes(cut.error), mixed.reason);
});

test("#1108: a red whose fix pass died never delivers: it Blocks on the red and the death, as an outage only when the death was a cut-off", () => {
  // What harness.mjs runCutOff leaves on a pass still cut off after its reruns (usage.mjs cutOffStands).
  const outage = { origin: "https://chatgpt.com", code: "retries_exhausted" };
  // The validation's end as its loop returns it for a fix pass that died (session.mjs validationLoop), after a work pass that ended well.
  const red = { green: false, passes: 1, lastOutput: "1 failing", command: "npm test", usage: [] };
  const ended = (fix) => ({ ...red, harness: { ...fix, ok: false, died: 1 }, died: true });
  const exit = (fix) => decideExit({ harness: { ok: true, died: 1, deaths: [fix] }, pr: pr(), commits: 2, validation: exitValidation(ended(fix)), record: { exit: "delivered", reason: "", questions: [] } });
  const killed = { error: "killed by SIGKILL" };
  const own = exit(killed);
  assert.deepEqual([own.exit, own.cause], ["blocked", "pendulum"]);
  assert.ok(own.reason.includes(red.command) && own.reason.includes(killed.error), own.reason);
  assert.deepEqual([exit({ error: "e", cutOff: outage }).exit, exit({ error: "e", cutOff: outage }).cause], ["blocked", "outage"]);
});

test("#1108: a work pass still cut off, its commands green on the head a conflict then took, delivers for the send-back; with no command run it Blocks as an outage", () => {
  // What harness.mjs runCutOff leaves on a pass still cut off after its reruns (usage.mjs cutOffStands).
  const outage = { origin: "https://chatgpt.com", code: "retries_exhausted" };
  const rec = { ok: false, error: "the provider's last word", cutOff: outage, lostToOutage: 2 };
  // The work stage's exit as worker.mjs decides it: one validation command, an open PR, the loop ended on the conflict.
  const exit = (validation) => decideExit({ harness: { ...rec, ok: rec.ok || validationOutweighs(validation, 1), died: 1, deaths: [rec] }, pr: pr(), commits: 2, validation: exitValidation(validation), record: { exit: "delivered", reason: "", questions: [] } });
  assert.deepEqual(exit({ green: false, passes: 2, lastOutput: "", command: "required checks ci", usage: [], conflict: true, commandsGreen: true }), { exit: "delivered", reason: "" });
  const none = exit({ green: false, passes: 1, lastOutput: "", command: "required checks ci", usage: [], conflict: true, commandsGreen: false });
  assert.deepEqual([none.exit, none.cause], ["blocked", "outage"]);
});

test("#1854: review offers a manual merge only for the conflict itself", () => {
  const conflict = { unresolved: "file", fix: "merge" };
  const exit = (pass, unresolvedCause) => reviewConflictExit({ ...conflict, pass, unresolvedCause });
  const cap = exit({ budgetExceeded: true });
  assert.deepEqual([cap.cause, nextOf(cap.cause), cap.fix], ["max-usd", "resume", undefined]);
  assert.equal(exit({ refusal: { status: 401 } }).cause, "setup");
  assert.equal(exit({ refusal: { status: 402 } }).cause, "provider-quota");
  const cut = exit({ cutOff: {} }, "outage");
  assert.deepEqual([cut.cause, cut.fix], ["outage", undefined]);
  assert.equal(exit(ok).fix, conflict.fix);
  assert.equal(exit(null).fix, conflict.fix);
  assert.equal(exit(ok, QUESTION_CAUSE).exit, "question");
});

test("#1113: a send-back's conflict left unresolved by a pass cut off after its reruns Blocks as an outage; any other keeps the work's", () => {
  const unresolved = "the worker could not resolve the conflict with `main` at abc1234 in `app.txt`: the conflict pass left a rebase in progress; nothing of it was pushed";
  const cutOff = { ok: false, error: "the provider's last word", cutOff: { origin: "https://api.anthropic.com", code: "connection_failed" }, lostToOutage: 2 };
  const exit = (conflictPass) => decideExit({ harness: { ok: false, died: 1 }, pr: pr(), commits: 2, unresolved, conflictPass });
  const cut = exit(cutOff);
  assert.deepEqual([cut.exit, cut.cause], ["blocked", "outage"]);
  assert.ok(cut.reason.startsWith(unresolved) && cut.reason.includes(cutOff.error), cut.reason);
  assert.deepEqual(exit({ ok: false, error: "killed by SIGKILL" }), { exit: "blocked", reason: unresolved, cause: "work" });
  assert.deepEqual(exit(null), { exit: "blocked", reason: unresolved, cause: "work" });
});

test("#1114: an exit record not asked because the pass before the ask was cut off Blocks as an outage, findings it left open included", () => {
  const record = { exit: "blocked", reason: "no exit record, and none was asked: cut off", questions: [] };
  const exit = (more) => decideExit({ harness: { ok: true }, pr: pr(), commits: 2, record, recordBasis: CUT_OFF_BASIS, ...more });
  assert.deepEqual(exit({}), { exit: "blocked", reason: record.reason, cause: "outage" });
  assert.equal(exit({ reviewUnaddressed: 2 }).cause, "outage");
  assert.equal(exit({ pr: null, commits: 0, harness: { ok: false } }).cause, "outage");
  // The same record filled in for want of budget is not the provider's.
  assert.notEqual(decideExit({ harness: { ok: true }, pr: pr(), commits: 2, record, recordBasis: "none" }).cause, "outage");
});

test("Block causes: each Block carries a code from the one closed list; refusals, the cap and GitHub's unstarted job are external, the rest not", async () => {
  const { BLOCK_CAUSES, blockCauseOf, blockMarker, refusalCause } = await import("../scripts/lib/logic.mjs");
  const { stageBlockCause } = await import("../scripts/lib/gateway-relay.mjs");
  assert.deepEqual(Object.keys(BLOCK_CAUSES), ["max-usd", "max-objective-usd", "gateway-budget", "provider-quota", "outage", "setup", "work", "pendulum"]);
  assert.deepEqual(Object.entries(BLOCK_CAUSES).filter(([, c]) => c.external).map(([k]) => k), ["max-usd", "max-objective-usd", "gateway-budget", "provider-quota", "outage"]);
  const ok = { ok: true };
  const cause = (args) => decideExit({ harness: ok, pr: { exists: true }, commits: 1, ...args }).cause;
  assert.equal(cause({ harness: { budgetExceeded: true } }), "max-usd");
  assert.equal(cause({ harness: { refusal: { harness: "codex", status: 429, type: "insufficient_quota" } } }), "provider-quota");
  assert.equal(cause({ harness: { refusal: { harness: "codex", status: null, type: "insufficient_funds" } } }), "gateway-budget");
  assert.equal(cause({ harness: { refusal: { harness: "claude", status: 401, type: "authentication_error" } } }), "setup");
  assert.equal(refusalCause({ harness: "claude", status: 402, type: null }), "provider-quota");
  assert.equal(cause({ validation: { passes: 1, green: false, notStarted: "GitHub never started the job" } }), "outage");
  assert.equal(cause({ validation: { passes: 2, green: false } }), "work");
  assert.equal(cause({ harness: { died: 2 } }), "pendulum");
  // The relay: the gateway's own refusal is the cause; calls of unknown cost never are (#483).
  assert.equal(stageBlockCause("work", { gatewayRefused: { type: "insufficient_funds" } }), "gateway-budget");
  assert.equal(stageBlockCause("max-usd", { unknown: 7 }), "max-usd");
  assert.equal(stageBlockCause("work", null), "work");
  // The notice's cause line: read back by structure; a code off the list is written and read as nothing external.
  assert.equal(blockCauseOf(`@dev Blocked (work): dollar cap reached\n${blockMarker("max-usd")}`), "max-usd");
  assert.equal(blockMarker("bogus"), '<!-- pendulum:block {"cause":"pendulum"} -->');
  assert.equal(blockCauseOf('<!-- pendulum:block {"cause":"bogus"} -->'), null);
  assert.equal(blockCauseOf("@dev Blocked (work): an older notice"), null);
  assert.equal(blockCauseOf(`${blockMarker("max-usd")}\n${blockMarker("work")}`), "work", "the last line is Pendulum's");
});

test("#962: a record line still reads after the comment is saved in GitHub's web editor, with CRLF line ends", async () => {
  const { blockCauseOf, blockMarker, blockReasonOf } = await import("../scripts/lib/logic.mjs");
  const body = `@dev Blocked (work): x.\r\n${blockMarker("max-usd", 4, { stage: "work", reason: "cap" })}\r\n`;
  assert.deepEqual([blockCauseOf(body), blockReasonOf(body)], ["max-usd", { stage: "work", reason: "cap" }]);
});

test("exitRecord: with no exit record and no budget left, the stage is blocked and the harness is not asked", async () => {
  const r = await exitRecord({ text: undefined, harness: "claude", model: "m", session: null, cwd: "/nonexistent", env: {}, eventsFile: null, deadlineAt: Date.now() + 60 * 60_000, maxUsd: 1, spentUsd: 1 });
  assert.deepEqual(r.record, { exit: "blocked", reason: "no exit record and no budget left to ask", questions: [] });
  assert.deepEqual(r.usage, [], "no call");
});

test("reviewMissed: a comments-only answer is a miss; one that judges an entry is not", () => {
  const entries = [{ id: "A", text: "a" }, { id: "B", text: "b" }];
  assert.equal(reviewMissed({ review: reviewOfValue(JSON.parse('{"comments": []}')), entries }), true);
  assert.equal(reviewMissed({ review: reviewOfValue(JSON.parse('{"acceptance":[{"entry":"B","met":false}],"comments":[]}')), entries }), false);
});
