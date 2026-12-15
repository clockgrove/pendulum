// Where each acceptance entry is proved (lib/proofs.mjs, #1107): the plan's structured proofs against what a stage of
// the repository runs, and the answers the plan-answer check recorded, as plain values. The first two cases are the two
// Blocks after the work that this check moves to the plan.
import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PENDULUM_PROTECTED, acceptanceEntries, decideExit, parseExitRecord, planDecidedMarker, planDecidedOf } from "../scripts/lib/logic.mjs";
import { planExit, planExitAsked, planProofsIn } from "../scripts/lib/ledger.mjs";
import { judgedAnswers, recordedAnswers } from "../scripts/lib/plan-answer.mjs";
import { askKey, decidedEntries, lateQuestion, misnamed, planQuestion, proofFacts, proofQuestion, reaskedUnprovable, unprovable } from "../scripts/lib/proofs.mjs";

const ENTRIES = [{ id: "1", text: "Each default-branch run of the build uploads a report of each test file's seconds." }, { id: "2", text: "A script compares two such reports." }, { id: "3", text: "The existing tests pass with the new name." }];
// The Action route with a required check: Pendulum runs no validation command itself, whatever the list holds.
const CHECKS_ROUTE = proofFacts({ validation: ["serial: npm run lint", "npm test", "npm run test:integration"], ciChecks: ["quality"], withChecks: false });
// The local route: its sandbox's validation commands run beside the required check.
const LOCAL_ROUTE = proofFacts({ validation: ["serial: npm run lint", "npm test"], ciChecks: ["quality"], withChecks: true });
const plan = (proofs, items = [{ id: "i1", text: "do it", acceptance: ["1", "2", "3"], files: ["src/report.mjs"] }]) => JSON.stringify({ items, proofs });
const asked = (proofs, facts, entries = ENTRIES, items = undefined) => unprovable(planProofsIn(plan(proofs, items)), entries, facts).map((u) => [u.entry, u.why]);
const sentBack = (proofs, facts) => misnamed(planProofsIn(plan(proofs)), ENTRIES, facts).map((u) => [u.entry, u.why]);

test("#1136: on a route whose required checks are its validation, a proof naming the test command goes back to the agent at its exit, again while it fixes something, and stands once it names the check", async () => {
  const named = [{ entry: "1", by: "diff" }, { entry: "2", by: "diff" }, { entry: "3", by: "command", command: "npm test" }];
  // Not a Question: no person is asked to rewrite an issue whose required check runs the command.
  assert.deepEqual(asked(named, CHECKS_ROUTE), []);
  assert.equal(planQuestion(planProofsIn(plan(named)), ENTRIES, CHECKS_ROUTE), "");
  assert.deepEqual(sentBack(named, CHECKS_ROUTE), [["3", "command"]]);
  // The plan's wording goes back to the session with the facts, and back again after a fix that still names a command.
  const fixes = [plan([...named.slice(0, 2), { entry: "3", by: "command", command: "npm run test:integration" }]), plan([...named.slice(0, 2), { entry: "3", by: "check", check: "quality" }])];
  let planText = plan(named);
  const faults = [];
  const end = await planExitAsked(() => planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: CHECKS_ROUTE }), ENTRIES, async () => {
    faults.push(planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: CHECKS_ROUTE }).kind);
    planText = fixes.shift();
    return true;
  });
  assert.deepEqual([faults, end.fault, end.ledger.proofs[2]], [["plan", "plan"], "", { entry: "3", by: "check", check: "quality" }]);
  // A Blocked exit keeps its own reason and its plan.
  assert.equal(planExit({ ledger: null, planText: plan(named), entries: ENTRIES, claim: ["i1"], exit: "blocked", facts: CHECKS_ROUTE }).fault, "");
});

test("#1136: a command is a plan-time Question only when the plan states no listed command or check runs it; stated of a command Pendulum runs here, it goes back to the agent", () => {
  assert.deepEqual(asked([{ entry: "3", by: "unrun", command: "npm run test:integration", needs: "unreachable" }], CHECKS_ROUTE), [["3", "unrun"]]);
  assert.deepEqual([asked([{ entry: "3", by: "unrun", command: "npm test", needs: "unreachable" }], LOCAL_ROUTE), sentBack([{ entry: "3", by: "unrun", command: "npm test", needs: "unreachable" }], LOCAL_ROUTE)], [[], [["3", "unrun"]]]);
});

test("#1179: a command the stage runs itself is no Question and goes back to nobody; only one the plan says it cannot run, with what it needs, is asked, and a plan that says neither goes back to the agent", () => {
  const local = [{ entry: "1", by: "stage", command: "npm run soak", hosts: [] }, { entry: "2", by: "stage", command: "node --test test/replay.test.mjs", hosts: [] }, { entry: "3", by: "check", check: "quality" }];
  const stands = (proofs, facts) => planExit({ ledger: null, planText: plan(proofs), entries: ENTRIES, claim: ["i1"], exit: "delivered", facts });
  assert.deepEqual([asked(local, CHECKS_ROUTE), stands(local, CHECKS_ROUTE).fault, asked(local, LOCAL_ROUTE), stands(local, LOCAL_ROUTE).fault], [[], "", [], ""]);
  const missing = [{ entry: "1", by: "unrun", command: "npm run soak", needs: "missing", addedBy: 12 }, { entry: "2", by: "unrun", command: "npm run e2e", needs: "protected-path" }];
  assert.deepEqual(asked(missing, LOCAL_ROUTE), [["1", "unrun"], ["2", "unrun"]]);
  assert.deepEqual(planProofsIn(plan(missing)).proofs[0], missing[0]);
  assert.equal(stands([{ entry: "1", by: "unrun", command: "npm run soak" }, ...local.slice(1)], LOCAL_ROUTE).kind, "plan");
});

test("#1189: a command the stage runs that reaches a host its sandbox does not allow is the plan-time Question; an allowed host, or a session with no sandbox list, asks nothing; hosts that are no host names go back to the agent", () => {
  const SANDBOXED = proofFacts({ validation: ["npm test"], ciChecks: ["quality"], withChecks: true, hosts: ["github.com", "*.example.org"] });
  const live = (hosts) => [{ entry: "2", by: "stage", command: "node scripts/reach.mjs", hosts }];
  const out = unprovable(planProofsIn(plan(live(["Example.com", "api.example.org"]))), ENTRIES, SANDBOXED);
  assert.deepEqual(out.map((u) => [u.entry, u.why, u.hosts]), [["2", "hosts", ["example.com"]]]);
  assert.deepEqual([asked(live(["api.example.org", "github.com"]), SANDBOXED), asked(live(["example.com"]), LOCAL_ROUTE), asked([{ entry: "2", by: "stage", command: "npm run soak", hosts: [] }], SANDBOXED)], [[], [], []]);
  const stands = (proofs) => planExit({ ledger: null, planText: plan(proofs), entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: SANDBOXED });
  assert.deepEqual([stands(live(["https://example.com/"])).kind, stands(live(["localhost"])).kind], ["plan", "plan"]);
});

test("#1203: a stage proof that leaves out `hosts` goes back to the agent at its exit, never stands as reaching none; once it names a host the sandbox denies, that is the plan-time Question", async () => {
  const SANDBOXED = proofFacts({ validation: ["npm test"], ciChecks: ["quality"], withChecks: true, hosts: ["github.com"] });
  const proofs = (live) => [{ entry: "1", by: "diff" }, { entry: "2", by: "stage", command: "node scripts/reach.mjs", ...live }, { entry: "3", by: "check", check: "quality" }];
  let planText = plan(proofs({}));
  const check = () => planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: SANDBOXED });
  assert.deepEqual([check().kind, asked(proofs({}), SANDBOXED)], ["plan", []]);
  // The left-out list hides no other proof: an `unrun` entry beside it is still asked, and on the unproven-entry hold it
  // still goes back to the agent with the pass's ledger written.
  assert.deepEqual(asked([{ entry: "1", by: "unrun", command: "npm run e2e", needs: "protected-path" }, ...proofs({}).slice(1)], SANDBOXED), [["1", "unrun"]]);
  const hold = planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "blocked", facts: SANDBOXED, held: ["2"] });
  assert.deepEqual([hold.kind, hold.write], ["plan", true]);
  let reasked = false;
  const end = await planExitAsked(check, ENTRIES, async () => {
    planText = plan(proofs({ hosts: ["example.com"] }));
    reasked = true;
    return true;
  });
  const late = reaskedUnprovable({ reasked, end, plan: planProofsIn(planText), entries: ENTRIES, facts: SANDBOXED });
  assert.deepEqual([end.fault, late.map((u) => [u.entry, u.why, u.hosts])], ["", [["2", "hosts", ["example.com"]]]]);
  assert.equal(planExit({ ledger: null, planText: plan(proofs({ hosts: [] })), entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: SANDBOXED }).fault, "", "`[]`: a command that reaches no host stands");
});

test("#1145: a proof that runs only after the merge is a plan-time Question; a protected-path hand-over is none, as the diff is none", () => {
  assert.deepEqual(asked([{ entry: "1", by: "after-merge" }], LOCAL_ROUTE), [["1", "after-merge"]]);
  // A route that protects the path the hand-over names: the proof stands whatever the protected list holds.
  const GUARDED = { ...LOCAL_ROUTE, protectedList: PENDULUM_PROTECTED };
  const form = [{ entry: "1", by: "handover", paths: [".github/ISSUE_TEMPLATE/report.yml"] }];
  assert.deepEqual([asked(form, GUARDED), sentBack(form, GUARDED), planQuestion(planProofsIn(plan(form)), ENTRIES, GUARDED)], [[], [], ""]);
});

test("a command Pendulum runs here, a required check or the diff proves an entry; a check that is not required, or a decision no answer recorded for that entry, goes back to the agent", () => {
  const proved = [{ entry: "1", by: "diff" }, { entry: "2", by: "command", command: "npm run lint" }, { entry: "3", by: "check", check: "quality" }];
  assert.deepEqual([asked(proved, LOCAL_ROUTE), sentBack(proved, LOCAL_ROUTE)], [[], []]);
  // Any maintainer comment cited as a decision proves nothing: only an answer the plan-answer check recorded does.
  const off = [{ entry: "1", by: "decision", decision: "comment:5" }, { entry: "3", by: "check", check: "tier2" }];
  assert.deepEqual([asked(off, LOCAL_ROUTE), sentBack(off, LOCAL_ROUTE)], [[], [["1", "decision"], ["3", "check"]]]);
});

test("only the entries a plan item not yet done serves are this stage's: one a merged part delivered is not asked about", () => {
  const items = [{ id: "i1", text: "a", acceptance: ["1"], done: 40 }, { id: "i2", text: "b", acceptance: ["2", "3"], files: ["src/b.mjs"] }];
  const proofs = [{ entry: "1", by: "after-merge" }, { entry: "2", by: "after-merge" }, { entry: "3", by: "check", check: "quality" }];
  assert.deepEqual(asked(proofs, LOCAL_ROUTE, ENTRIES, items), [["2", "after-merge"]]);
});

test("an entry asked about as after-merge, once a maintainer decision answers the Question, is provable on the rerun whatever its plan still says; the answer is recorded and never judged again", async () => {
  const facts = (decided) => proofFacts({ validation: ["npm test"], ciChecks: ["quality"], withChecks: true, decided });
  const again = [{ entry: "1", by: "after-merge" }];
  assert.deepEqual(asked(again, facts([])), [["1", "after-merge"]], "control: unanswered, it is asked");
  const askedAt = { [askKey(ENTRIES[0])]: "2026-12-12T10:00:00Z" };
  const reply = [{ author: "owner", at: "2026-12-12T10:05:00Z", body: "x", key: "comment:21" }];
  const judged = (verdict, decided = {}) => judgedAnswers(askedAt, reply, { source: { full: "o/r" }, check: { judge: async () => verdict }, entries: ENTRIES, decided });
  assert.deepEqual(decidedEntries(await judged(null), ENTRIES), [], "no verdict keeps it open");
  const answered = await judged(true);
  assert.deepEqual(decidedEntries(answered, ENTRIES), [{ entry: "1", decision: "comment:21" }]);
  assert.deepEqual(asked(again, facts(decidedEntries(answered, ENTRIES))), []);
  // Recorded on Pendulum's progress comment, the answer stands on a later run with no judgment, while its decision does.
  const self = "pendulum[bot]";
  const record = planDecidedOf([{ user: { login: self }, body: `<!-- pendulum:7:progress:work:1 -->\n${planDecidedMarker(Object.fromEntries(answered))}` }], { issue: 7, self });
  assert.deepEqual(decidedEntries(await judged(false, record), ENTRIES), [{ entry: "1", decision: "comment:21" }]);
  assert.deepEqual(decidedEntries(await judgedAnswers(askedAt, [], { check: { judge: async () => true }, entries: ENTRIES, decided: record }), ENTRIES), [], "its decision gone (a restart), the record answers nothing");
});

test("an answer belongs to the entry's text, not its place: an entry moved by an edit keeps it, one new to that place or rewritten has none", async () => {
  const before = acceptanceEntries("## Acceptance\n\n- The CLI prints the total.\n- Default-branch runs upload a timing report.\n");
  const after = acceptanceEntries("## Acceptance\n\n- The CLI prints the total.\n- The build deploys on merge.\n- Default-branch runs upload a timing report.\n- The CLI prints the grand total.\n");
  const record = { [askKey(before[1])]: "comment:21" };
  const decisions = [{ author: "owner", at: "2026-12-12T10:05:00Z", body: "x", key: "comment:21" }];
  const answered = await judgedAnswers({ [askKey(before[1])]: "2026-12-12T10:00:00Z" }, decisions, { check: null, entries: after, decided: record });
  const facts = proofFacts({ validation: ["npm test"], withChecks: true, decided: decidedEntries(answered, after) });
  const items = [{ id: "i1", text: "x", acceptance: after.map((e) => e.id), files: ["src/x.mjs"] }];
  const proofs = after.map((e) => ({ entry: e.id, by: "after-merge" }));
  assert.deepEqual(asked(proofs, facts, after, items), [["1", "after-merge"], ["2", "after-merge"], ["4", "after-merge"]]);
  // A label is no part of the words: relabelled, the entry keeps its answer; reworded, it has none.
  const [relabelled, reworded] = ["- **A3:** Default-branch runs upload a timing report.", "- **A2:** Default-branch runs upload a timing summary."].map((l) => acceptanceEntries(`## Acceptance\n\n${l}\n`)[0]);
  const labelled = acceptanceEntries("## Acceptance\n\n- **A2:** Default-branch runs upload a timing report.\n")[0];
  assert.deepEqual([relabelled.id, askKey(relabelled) === askKey(labelled), askKey(labelled) === askKey(before[1]), askKey(reworded) === askKey(labelled)], ["A3", true, true, false]);
});

test("an entry a maintainer decision answered holds nothing at delivery when the worker lists it unproven, by its id; any other still Blocks", () => {
  const record = parseExitRecord(JSON.stringify({ exit: "delivered", reason: "", unproven: [{ entry: "1", command: "npm run upload", why: "other" }] }));
  const decide = (answered) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 1, green: true }, record, answered });
  assert.deepEqual([decide(["1"]).exit, decide(["2"]).exit, decide([]).exit], ["delivered", "blocked", "blocked"]);
  assert.deepEqual(decide([]).unprovenEntries, ["1"]);
  // The review stage's answer pass reads the answer from Pendulum's own record, judging nothing, while its decision stands.
  const self = "pendulum[bot]";
  const comments = [{ user: { login: self }, body: `<!-- pendulum:7:progress:work:1 -->\n${planDecidedMarker({ [askKey(ENTRIES[0])]: "comment:21" })}` }];
  const reviewAnswered = (decisions) => decidedEntries(recordedAnswers(planDecidedOf(comments, { issue: 7, self }), decisions), ENTRIES).map((d) => d.entry);
  assert.deepEqual([decide(reviewAnswered([{ key: "comment:21" }])).exit, decide(reviewAnswered([])).exit], ["delivered", "blocked"]);
});

test("an entry the exit's re-ask left unprovable is the plan-time Question even when the worker's own unproven list Blocked on it; a Block on anything else stands", () => {
  const late = [{ entry: "1", text: ENTRIES[0].text, proof: { entry: "1", by: "after-merge" }, why: "after-merge" }];
  const exitOf = (unproven, exit = "delivered") => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 1, green: true }, record: parseExitRecord(JSON.stringify({ exit, reason: "", questions: exit === "question" ? [{ question: "q", test: "decision", existing: "x" }] : [], unproven })) });
  const on = (unproven) => lateQuestion(exitOf(unproven), late, LOCAL_ROUTE)?.exit ?? null;
  assert.deepEqual([on([{ entry: "1", why: "other" }]), on([{ entry: "1", why: "other" }, { entry: "2", why: "other" }]), on([])], ["question", null, "question"]);
  assert.equal(lateQuestion({ exit: "blocked", reason: "red checks", cause: "work" }, late, LOCAL_ROUTE), null);
  assert.equal(lateQuestion(exitOf([]), [], LOCAL_ROUTE), null);
});

test("a plan the exit's re-ask made stand is checked again: a proof it added that no stage here can run is the plan-time Question, not a delivery", async () => {
  // A ledger from before proofs: the exit's check asks for one per entry, and the re-ask writes one only after the merge.
  const ledger = { items: [{ id: "i1", text: "do it", acceptance: ["1", "2", "3"], files: ["src/report.mjs"] }], revisions: [] };
  let planText = JSON.stringify({ items: ledger.items });
  let reasked = false;
  const end = await planExitAsked(() => planExit({ ledger, planText, entries: ENTRIES, claim: ["i1"], exit: "delivered", parts: 0 }), ENTRIES, async () => {
    planText = plan([{ entry: "1", by: "after-merge" }, { entry: "2", by: "command", command: "npm test" }, { entry: "3", by: "diff" }]);
    reasked = true;
    return true;
  });
  assert.equal(end.fault, "");
  const late = (r) => reaskedUnprovable({ reasked: r, end, plan: planProofsIn(planText), entries: ENTRIES, facts: LOCAL_ROUTE }).map((u) => [u.entry, u.why]);
  assert.deepEqual(late(reasked), [["1", "after-merge"]]);
  assert.deepEqual(late(false), [], "with no re-ask the plan-time check already read these proofs");
});

test("#1136: the plan-fix asks end once a fault comes back, an earlier one included; a fault is compared whole, never as its clipped text", async () => {
  const a = plan([{ entry: "1", by: "diff" }, { entry: "2", by: "diff" }, { entry: "3", by: "command", command: "npm test" }]);
  const b = plan([{ entry: "1", by: "diff" }, { entry: "2", by: "diff" }, { entry: "3", by: "check", check: "lint" }]);
  let planText = a;
  let asks = 0;
  const end = await planExitAsked(() => planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: CHECKS_ROUTE }), ENTRIES, async () => {
    asks += 1;
    planText = planText === a ? b : a;
    return true;
  });
  assert.deepEqual([asks, end.kind], [2, "plan"]);
  // Two commands that share their first hundred characters are two faults.
  const long = (tail) => planExit({ ledger: null, planText: plan([{ entry: "1", by: "diff" }, { entry: "2", by: "diff" }, { entry: "3", by: "command", command: `node scripts/${"x".repeat(120)}${tail}` }]), entries: ENTRIES, claim: ["i1"], exit: "delivered", facts: CHECKS_ROUTE }).key;
  assert.notEqual(long("a"), long("b"));
});

test("#1136: a Block that is only the unproven-entry hold, on an entry planned as a command this stage does not run, goes back to the agent; restated as unrun, the hold becomes the plan-time Question", async () => {
  const record = (unproven) => parseExitRecord(JSON.stringify({ exit: "delivered", reason: "", unproven }));
  const decide = (unproven) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 1, green: true }, record: record(unproven) });
  const decision = decide([{ entry: "1", command: "node scripts/live.mjs", why: "denied-host" }]);
  const rest = [{ entry: "2", by: "diff" }, { entry: "3", by: "check", check: "quality" }];
  let planText = plan([{ entry: "1", by: "command", command: "node scripts/live.mjs" }, ...rest]);
  let asks = 0;
  const check = () => planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: decision.exit, facts: CHECKS_ROUTE, held: decision.unprovenEntries });
  const end = await planExitAsked(check, ENTRIES, async () => {
    asks += 1;
    planText = plan([{ entry: "1", by: "unrun", command: "node scripts/live.mjs", needs: "unreachable" }, ...rest]);
    return true;
  });
  const late = reaskedUnprovable({ reasked: asks > 0, end, plan: planProofsIn(planText), entries: ENTRIES, facts: CHECKS_ROUTE });
  assert.deepEqual([decision.exit, asks, end.fault, lateQuestion(decision, late, CHECKS_ROUTE)?.exit], ["blocked", 1, "", "question"]);
  // A Block on anything else keeps its reason: its plan is not checked.
  planText = plan([{ entry: "1", by: "command", command: "node scripts/live.mjs" }, ...rest]);
  assert.equal(planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: "blocked", facts: CHECKS_ROUTE }).fault, "");
});

test("#1139: the worker's own Block on an entry it lists unproven, planned as a command this stage does not run, goes back to the agent; restated as unrun it is the plan-time Question, still misnamed it keeps its Block", async () => {
  const denied = { entry: "1", command: "node scripts/live.mjs", why: "denied-host", hosts: ["example.com"] };
  const decide = (fields, more = {}) => decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 1, green: true }, record: parseExitRecord(JSON.stringify({ exit: "blocked", reason: "example.com denied", ...fields })), ...more });
  const rest = [{ entry: "2", by: "diff" }, { entry: "3", by: "check", check: "quality" }];
  const unrun = plan([{ entry: "1", by: "unrun", command: "node scripts/live.mjs", needs: "unreachable" }, ...rest]);
  const run = async (decision, fixed, ownFix = null) => {
    let planText = plan([{ entry: "1", by: "command", command: "node scripts/live.mjs" }, ...rest]);
    let asks = 0;
    const end = await planExitAsked(() => planExit({ ledger: null, planText, entries: ENTRIES, claim: ["i1"], exit: decision.exit, facts: CHECKS_ROUTE, held: decision.unprovenEntries }), ENTRIES, async () => {
      asks += 1;
      planText = fixed ?? planText;
      return true;
    });
    const late = reaskedUnprovable({ reasked: asks > 0, end, plan: planProofsIn(planText), entries: ENTRIES, facts: CHECKS_ROUTE });
    return { asks, fault: Boolean(end.fault), late, question: lateQuestion(decision, late, CHECKS_ROUTE, ownFix) };
  };
  const decision = decide({ deniedHosts: ["example.com"], unproven: [denied] });
  assert.deepEqual([decision.exit, decision.cause, decision.unprovenEntries], ["blocked", "setup", ["1"]]);
  const asked = await run(decision, unrun);
  assert.deepEqual([asked.asks, asked.fault, asked.question?.exit], [1, false, "question"]);
  const still = await run(decision, null);
  assert.deepEqual([still.asks, still.fault, still.question], [1, true, null]);
  // The Question keeps the worker's own reason beside the proof's, and the fix of the variables its shell lacked, which
  // an answer leaves undone; the unproven-entry hold has no reason of its own to keep.
  assert.equal(asked.question.reason, [decision.reason, proofQuestion(asked.late, CHECKS_ROUTE)].join("; "));
  const lacked = decide({ missingSecrets: ["LIVE_KEY"], unproven: [denied] });
  const secrets = await run(lacked, unrun, "opt LIVE_KEY in");
  assert.equal(secrets.question.reason, [lacked.reason, proofQuestion(secrets.late, CHECKS_ROUTE), "opt LIVE_KEY in"].join("; "));
  const hold = decideExit({ harness: { ok: true }, pr: { exists: true, draft: true, body: "" }, commits: 1, validation: { passes: 1, green: true }, record: parseExitRecord(JSON.stringify({ exit: "delivered", reason: "", unproven: [denied] })) });
  assert.equal(lateQuestion(hold, asked.late, CHECKS_ROUTE, "opt LIVE_KEY in").reason, proofQuestion(asked.late, CHECKS_ROUTE));
  // An entry a listed required check proves, or a maintainer decision answered, holds nothing, as on the hold.
  const listed = decide({ deniedHosts: ["example.com"], unproven: [denied, { entry: "3", command: "npm test", why: "sandbox", check: "quality" }, { entry: "2", command: "npm run upload", why: "other" }] }, { ciChecks: ["quality"], answered: ["2"] });
  assert.deepEqual(listed.unprovenEntries, ["1"]);
  assert.equal((await run(listed, unrun)).question?.exit, "question");
});
