import "./temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localAppIdCheck } from "../scripts/doctor.mjs";
import { Local, resumeDecision } from "../scripts/local.mjs";
import { accountWaitMark, accountWaitOf } from "../scripts/lib/account-wait.mjs";
import { readLocalAppId, saveLocalAppId } from "../scripts/lib/app-id.mjs";
import { issueText } from "../scripts/lib/ci-request.mjs";
import { pendulumOwn } from "../scripts/lib/finish-card.mjs";
import { ownComment } from "../scripts/lib/github.mjs";
import { IMAGE_TITLE, imageMarkerLine, listImagesSteps } from "../scripts/lib/image.mjs";
import { planRefusal } from "../scripts/lib/ledger.mjs";
import { ACTIONS_APP, ACTIONS_APP_ID, JOB_TOKEN_LOGIN, decisionsReadMarker, decisionsReadOf, marker, ownRecord, pendulumAppId, setPendulumApp, setSelf, trustedAuthor } from "../scripts/lib/logic.mjs";
import { exitsBody, exitsOf, leaseTake } from "../scripts/lib/reconcile.mjs";
import { coveredHead, coveredTail } from "../scripts/lib/session.mjs";

// Pendulum's App id on this machine (#564): the repository variable, read again with the gh login's token on a 403, and
// its readable local copy beside the local token, which setup, serve and doctor save for `pendulum report`.

const home = () => process.env.HOME;
const copyFile = () => join(home(), ".config", "pendulum", "repos", "o", "r.json");
const dropCopies = () => rmSync(join(home(), ".config", "pendulum", "repos"), { recursive: true, force: true });

setSelf("dev");
setPendulumApp(7);
const app = { user: { login: "x[bot]", type: "Bot" }, performed_via_github_app: { id: 7, slug: "x" } };
const at = "2026-12-01T00:00:00Z";
const record = { kind: "delivered", stage: "work", pr: 3, at };
const exits = { ...app, body: exitsBody(1, [record]), updated_at: at };

test("a local login reads the configured App's exits", () => {
  assert.deepEqual(exitsOf([exits], 1).records, [record]);
});

test("another App's exits are ignored even with the same bot login", () => {
  const other = { ...exits, performed_via_github_app: { id: 8, slug: "x" } };
  assert.deepEqual(exitsOf([other], 1).records, []);
});

test("App exits with an unknown App id are unread", (t) => {
  setPendulumApp(null);
  t.after(() => setPendulumApp(7));
  assert.equal(ownRecord(exits), false);
  assert.equal(exitsOf([exits], 1).unread, true);
});

test("the minted bot login settles ownership even beside a replaced App's exits", (t) => {
  setSelf("new[bot]");
  setPendulumApp(null);
  t.after(() => {
    setSelf("dev");
    setPendulumApp(7);
  });
  const current = { ...exits, user: { login: "new[bot]", type: "Bot" }, performed_via_github_app: { id: 8, slug: "new" } };
  assert.deepEqual(exitsOf([exits, current], 1).records, [record]);
});

test("the job token cannot hold a local Objective while the App id is unknown", (t) => {
  setPendulumApp(null);
  t.after(() => setPendulumApp(7));
  const job = { ...exits, user: { login: JOB_TOKEN_LOGIN, type: "Bot" }, performed_via_github_app: { id: ACTIONS_APP_ID, slug: ACTIONS_APP } };
  assert.deepEqual(exitsOf([job], 1).records, []);
});

test("a stranger commenting through an App cannot hold the plan", (t) => {
  setPendulumApp(null);
  t.after(() => setPendulumApp(7));
  const stranger = { ...exits, user: { login: "mallory", type: "User" }, author_association: "NONE" };
  assert.deepEqual(exitsOf([stranger], 1).records, []);
  assert.equal(planRefusal([{ ...stranger, body: marker(1, "plan") }], 1), null);
});

test("an unset App id is no proof that an App's plan is a stranger's", (t) => {
  setPendulumApp("");
  t.after(() => setPendulumApp(7));
  assert.notEqual(planRefusal([{ ...exits, body: marker(1, "plan") }], 1), null);
});

const loop = () => Object.assign(Object.create(Local.prototype), { repo: { full: "o/r" }, repoFull: "o/r" });

test("a stage gets the notice App and a local record id without permission to post records", () => {
  const local = loop();
  local.noticeApp = { appId: "7" };
  const env = local.baseEnv();
  assert.equal(env.PENDULUM_NOTICE_APP_ID, "7");
  assert.equal(env.PENDULUM_APP_ID_READ, "7");
  assert.equal(env.PENDULUM_APP_ID_CONFIRMED, "");
});

test("a cached Variables refusal keeps the gh login's App answer", async () => {
  const local = Object.assign(loop(), { token: "t", noticeApp: { appId: "7" }, appVariable: 7, variablesRefused: 403, variablesRefusedToken: "t", variablesRefusedAt: 0 });
  local.keepAppId = local.keepAppId.bind(local, { fallback: () => null });
  await local.readVariables({ now: 1 });
  assert.equal(local.appVariable, 7);
});

test("removing the variable leaves the App's exits unread even with a local copy", async (t) => {
  t.after(dropCopies);
  t.after(() => setPendulumApp(7));
  const local = loop();
  await local.takeVariables({ vars: { PENDULUM_APP_ID: "7" } });
  await local.takeVariables({ vars: {} });
  assert.equal(exitsOf([exits], 1).unread, true);
});

test("a pick cannot take a new lease past unverified exits", (t) => {
  setPendulumApp("");
  t.after(() => setPendulumApp(7));
  assert.equal(leaseTake([exits], 1, { holder: "loop", route: "local", action: "start work" }, Date.parse(at)).unread, true);
});

test("an unread ledger stops an explicit local run before it can default to work", () => {
  assert.throws(() => resumeDecision({ issue: { open: true }, exits: [], ledger: { unread: true } }, "loop"), { unread: true });
});

test("a loop learns a replacement App on its next variables list", async (t) => {
  t.after(dropCopies);
  t.after(() => setPendulumApp(7));
  const local = loop();
  await local.takeVariables({ vars: { PENDULUM_APP_ID: "7" } });
  await local.takeVariables({ vars: { PENDULUM_APP_ID: "8" } });
  assert.equal(pendulumAppId(), 8);
});

test("a person using the App's user token owns no records", () => {
  assert.equal(ownRecord({ ...app, user: { login: "mallory", type: "User" } }), false);
});

test("the App's bot login on a User is insufficient", () => {
  assert.equal(ownRecord({ ...app, user: { ...app.user, type: "User" } }), false);
});

test("a bot through the right App must match its slug", () => {
  assert.equal(ownRecord({ ...app, user: { login: "mallory[bot]", type: "Bot" } }), false);
});

test("even a learned bot login needs the App on each comment", () => {
  assert.equal(ownRecord(app), true);
  assert.equal(ownRecord({ user: app.user }), false);
});

test("an App marker is trusted without making its author a maintainer", () => {
  assert.equal(trustedAuthor(app), true);
  assert.equal(JSON.parse(issueText(app)).maintainer, false);
});

test("an upsert recognizes the App's comment", () => {
  assert.equal(ownComment(exits), true);
});

test("the App's covered record identifies the reviewed head", () => {
  const sha = "a".repeat(40);
  const body = `<!-- pendulum:1:covered:${coveredTail(sha)}`;
  assert.equal(coveredHead({ issue: 1, comments: [{ ...app, body }] })?.sha, sha);
});

test("the App's account wait is found by its marker", () => {
  assert.equal(accountWaitOf([{ ...app, id: 2, body: accountWaitMark(1) }], 1)?.id, 2);
});

test("the App's build record on the operator's image issue is read", () => {
  const sha = "a".repeat(40);
  const body = `${marker(1, "image")}\n${imageMarkerLine([{ sha, vendor: "test", builtAt: at }])}`;
  const steps = listImagesSteps();
  steps.next();
  steps.next([{ number: 1, user: { login: "dev" }, title: IMAGE_TITLE }]);
  assert.equal(steps.next([{ ...app, body }]).value.builds[0]?.sha, sha);
});

test("progress decisions include the App's read record", () => {
  const read = { "comment:1": at };
  const body = `<!-- pendulum:1:progress:work:1 -->\n${decisionsReadMarker(read)}`;
  assert.deepEqual(decisionsReadOf([{ ...app, body }], { issue: 1, self: "dev" }), read);
});

test("cards and caps use the primed App id without a notice token", () => {
  assert.equal(pendulumOwn()(app), true);
});

test("local doctor fails for a missing App variable", async () => {
  const row = await localAppIdCheck({ repo: { full: "o/r" }, listed: { vars: {} }, appId: "7" });
  assert.equal(row.status, "FAIL");
});

test("local doctor fails for another App's id", async (t) => {
  t.after(dropCopies);
  const row = await localAppIdCheck({ repo: { full: "o/r" }, listed: { vars: { PENDULUM_APP_ID: "8" } }, appId: "7" });
  assert.equal(row.status, "FAIL");
});

test("the App id's local copy: readable, written by its owner alone, never through a link; an id that is no App id is refused", () => {
  try {
    assert.deepEqual(readLocalAppId("o/r"), { id: null, file: copyFile() });
    assert.deepEqual(saveLocalAppId("o/r", "5487746"), { file: copyFile(), saved: true });
    assert.deepEqual(JSON.parse(readFileSync(copyFile(), "utf8")), { appId: 5487746 });
    assert.equal(lstatSync(copyFile()).mode & 0o777, 0o644, "no secret: readable");
    assert.equal(lstatSync(join(copyFile(), "..")).mode & 0o777, 0o700);
    assert.deepEqual(saveLocalAppId("o/r", 5487746), { file: copyFile(), saved: false }, "the same id: nothing written");
    assert.deepEqual(readLocalAppId("o/r"), { id: 5487746, file: copyFile() });
    assert.throws(() => saveLocalAppId("o/r", "pendulum-app"), /is no GitHub App id/);
    assert.throws(() => saveLocalAppId("../r", 1), /must be OWNER\/NAME/);
    chmodSync(copyFile(), 0o664);
    assert.match(readLocalAppId("o/r").problem, /r\.json is writable by others \(mode 664\); chmod go-w /);
    assert.throws(() => saveLocalAppId("o/r", 7), /writable by others .*the App id was not saved/);
    // The owner's folder writable by others: the file in it could be swapped, so it is not read.
    chmodSync(copyFile(), 0o644);
    chmodSync(join(copyFile(), ".."), 0o777);
    assert.match(readLocalAppId("o/r").problem, /repos\/o is writable by others \(mode 777\)/);
    chmodSync(join(copyFile(), ".."), 0o700);
    // The file itself a link: never followed.
    rmSync(copyFile());
    const target = join(mkdtempSync(join(tmpdir(), "target-")), "r.json");
    writeFileSync(target, JSON.stringify({ appId: 99 }), { mode: 0o644 });
    symlinkSync(target, copyFile());
    assert.match(readLocalAppId("o/r").problem, /r\.json is a symbolic link/);
    // A link in place of the owner's folder: neither read nor written through.
    dropCopies();
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    writeFileSync(join(elsewhere, "r.json"), JSON.stringify({ appId: 99 }));
    mkdirSync(join(home(), ".config", "pendulum", "repos"), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, join(home(), ".config", "pendulum", "repos", "o"));
    assert.match(readLocalAppId("o/r").problem, /repos\/o is a symbolic link/);
    assert.equal(readLocalAppId("o/r").id, null);
    assert.throws(() => saveLocalAppId("o/r", 7), /symbolic link/);
  } finally {
    dropCopies();
  }
});
