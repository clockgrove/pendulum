// #605: a MEMBER or COLLABORATOR author association says only that a person belongs to the organization or was added
// to the repository: a read-only member, or a read- or triage-role collaborator, has one without write access. Pendulum
// counts such an author as someone who can push only once GitHub's permission read says write, read at most once per
// login and within a bound; a read that fails trusts nobody.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WRITE_PERMISSIONS, localSpendOf, threadsOf, writersFresh } from "../scripts/lib/github.mjs";
import { AUTHOR_READS_MAX, FAILED_READ_MS, VERIFIED_TTL_MS, decisionSpendMarker, githubWriter, marker, pushAuthor, reviewBody, setMaintainers, setReadFailed, setSelf, setVerified, setWriters, takeAuthorRead, trustedAuthor, unverifiedAuthors, verifiedWriter, writersListed } from "../scripts/lib/logic.mjs";
import { findingInput } from "../scripts/lib/finding-check.mjs";
import { findingsOf } from "./fixtures/review-steps.mjs";

const SELF = "pendulum-app[bot]";
const REPO = { owner: "acme", name: "app", full: "acme/app" };
const app = { login: SELF, type: "Bot" };
const user = (login) => ({ login, type: "User" });

/** `fn` with Pendulum's own login set and, to start, no writer list and no permission read in memory. */
async function trusting(fn) {
  setSelf(SELF);
  setWriters(REPO.full, []);
  try {
    return await fn();
  } finally {
    setSelf(null);
    setWriters(null, []);
  }
}

// A review carrying Pendulum's review marker, its findings in the body (as postReview sets out those GitHub took in no line).
const markedReview = (id, author, association) => ({ id, user: author, author_association: association, body: reviewBody(`${marker(7, "review")}\nPendulum reviewer: one comment-only pass.`, [{ path: "src/a.ts", line: 3, body: "FINDING, acceptance 1" }]), commit_id: "a".repeat(40) });

test("#605: a read-only MEMBER's review body with Pendulum's marker is not Pendulum's: its findings are nobody's to answer; a member who can write is trusted", () =>
  trusting(async () => {
    const reviews = [markedReview(1, user("viewer"), "MEMBER"), markedReview(2, user("triager"), "COLLABORATOR")];
    // The permission reads: read and triage are no write access.
    for (const [login, permission] of [["viewer", "read"], ["triager", "triage"]]) setVerified(REPO.full, login, WRITE_PERMISSIONS.has(permission));
    const none = await findingsOf({ reviews }, null);
    assert.deepEqual(none.result, [], "local mode, where Pendulum's reviews are told by author: a read-only author's are none");
    assert.deepEqual(none.names, ["lineComments", "reviews"], "no finding in a body of Pendulum's: the PR's comments are not read");
    setVerified(REPO.full, "dev", WRITE_PERMISSIONS.has("write"));
    const mine = await findingsOf({ reviews: [markedReview(3, user("dev"), "MEMBER")] }, null);
    assert.deepEqual(mine.result.map((f) => f.id), ["r3-1"]);
    assert.deepEqual(mine.names, ["lineComments", "reviews", "comments"]);
  }));

test("#605: a read-only MEMBER's thread is not a writer's: their review is not Pendulum's and their reply answers nothing; a writer's reply does", () =>
  trusting(() => {
    const review = (author, association) => ({ body: `${marker(7, "review")}\nPendulum's review`, authorAssociation: association, author });
    const root = (by) => ({ databaseId: 100, body: "acceptance 1: a finding", authorAssociation: "NONE", author: { __typename: "Bot", login: "pendulum-app" }, pullRequestReview: by });
    const reply = (login, body) => ({ databaseId: 101, body, authorAssociation: "MEMBER", author: { __typename: "User", login } });
    const thread = (id, by, replies = []) => ({ id, isResolved: false, path: "src/a.ts", line: 3, originalLine: 3, comments: { nodes: [root(by), ...replies] } });
    const ours = review({ __typename: "Bot", login: "pendulum-app" }, "NONE");
    const nodes = [thread("T_forged", review({ __typename: "User", login: "viewer" }, "MEMBER")), thread("T_viewer", ours, [reply("viewer", "Fine as is.")]), thread("T_dev", ours, [reply("dev", "Keep it: decided.")])];
    // The authors reviewThreads has read (verifyAuthors): each login once, however many of their comments there are.
    const authors = [{ user: user("viewer"), author_association: "MEMBER" }, { user: user("viewer"), author_association: "MEMBER" }, { user: user("dev"), author_association: "MEMBER" }, { user: app, author_association: "NONE" }];
    assert.deepEqual(unverifiedAuthors(REPO.full, authors), ["viewer", "dev"]);
    setVerified(REPO.full, "viewer", WRITE_PERMISSIONS.has("read"));
    setVerified(REPO.full, "dev", WRITE_PERMISSIONS.has("maintain"));
    assert.deepEqual(unverifiedAuthors(REPO.full, authors), [], "read once: the answers count for the window");
    const byId = Object.fromEntries(threadsOf(nodes, { issue: 7 }).map((t) => [t.id, t]));
    assert.equal(byId.T_forged.by, null, "a review a read-only member wrote with Pendulum's marker opens no thread of Pendulum's");
    assert.deepEqual([byId.T_viewer.by, byId.T_viewer.answered], ["ours", false], "a read-only member's reply answers nothing");
    assert.deepEqual([byId.T_dev.by, byId.T_dev.answered], ["ours", true], "a member who can write answers");
  }));

test("#605: a failed permission read fails closed and is not read again for a minute, so a flapping login costs the readers nothing meanwhile", (t) =>
  trusting(() => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const c = { id: 1, user: user("dev"), author_association: "COLLABORATOR", body: `${marker(7, "queue-red")}x` };
    assert.deepEqual(unverifiedAuthors(REPO.full, [c]), ["dev"]);
    setReadFailed(REPO.full, "dev");
    assert.equal(trustedAuthor(c), false, "unread: not trusted");
    assert.equal(verifiedWriter("dev"), null);
    t.mock.timers.tick(FAILED_READ_MS - 1);
    assert.deepEqual(unverifiedAuthors(REPO.full, [c]), [], "no read again within the minute");
    t.mock.timers.tick(1);
    assert.deepEqual(unverifiedAuthors(REPO.full, [c]), ["dev"], "read again after it");
    setVerified(REPO.full, "dev", WRITE_PERMISSIONS.has("write"));
    assert.equal(trustedAuthor(c), true, "its write answer counts");
    assert.deepEqual(unverifiedAuthors(REPO.full, [c]), [], "an answer is kept for the window");
  }));

test("#605: permission reads are bounded per ten-minute window of their own, and an answer counts in its window only, whatever the writer list's reads", (t) =>
  trusting(() => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const many = Array.from({ length: AUTHOR_READS_MAX + 3 }, (_, i) => ({ id: i + 1, user: user(`member${i}`), author_association: "MEMBER", body: "x" }));
    const logins = unverifiedAuthors(REPO.full, many);
    assert.equal(logins.length, AUTHOR_READS_MAX + 3);
    const taken = logins.map((l) => takeAuthorRead(REPO.full, l));
    assert.deepEqual(taken, logins.map((_, i) => (i < AUTHOR_READS_MAX ? true : "over")), "past the bound, each login is refused, said once");
    assert.equal(takeAuthorRead(REPO.full, logins.at(-1)), false, "and not said again");
    for (const l of logins.slice(0, AUTHOR_READS_MAX)) setVerified(REPO.full, l, WRITE_PERMISSIONS.has("write"));
    assert.deepEqual(many.map(trustedAuthor), many.map((_, i) => i < AUTHOR_READS_MAX));
    // Pendulum itself and the repository's owner need no read.
    assert.deepEqual(unverifiedAuthors(REPO.full, [{ user: app, author_association: "MEMBER" }, { user: user("boss"), author_association: "OWNER" }]), []);
    assert.equal(trustedAuthor({ user: user("boss"), author_association: "OWNER" }), true);
    // A writer list read again (primeWriters) starts no new window: the bound and the answers still hold.
    setWriters(REPO.full, []);
    assert.equal(takeAuthorRead(REPO.full, "member0"), "over");
    assert.equal(trustedAuthor(many[0]), true);
    // The window over: no answer read in it counts any more, so a permission revoked meanwhile stops counting, even
    // with no writer list read since; the reads start over.
    t.mock.timers.tick(VERIFIED_TTL_MS);
    assert.equal(trustedAuthor(many[0]), false);
    assert.equal(unverifiedAuthors(REPO.full, many).length, many.length);
    assert.equal(takeAuthorRead(REPO.full, "member0"), true);
  }));

test("#605: a writer list another repository's reads started over is read again, however fresh", () =>
  trusting(() => {
    // An organization owner whose membership is private: an App's token sees CONTRIBUTOR, so only the list tells.
    const c = { user: user("private-owner"), author_association: "CONTRIBUTOR" };
    const at = Date.now();
    setWriters(REPO.full, ["private-owner"]);
    assert.equal(trustedAuthor(c), true);
    assert.equal(writersFresh(REPO.full, at), true, "fresh: no read");
    assert.equal(writersFresh(REPO.full, at, at + 10 * 60_000), false, "read again once old");
    assert.equal(writersFresh("acme/other", at), false, "another repository's list is read for it");
    setVerified("acme/other", "someone", false);
    setVerified(REPO.full, "someone", false);
    assert.equal(writersListed(), false);
    assert.equal(trustedAuthor(c), false, "the list started over");
    assert.equal(writersFresh(REPO.full, at), false, "so it is read again");
  }));

test("#605: today's spend counts a MEMBER's decision lines only when their permission reads as write", () =>
  trusting(() => {
    const today = new Date().toISOString().slice(0, 10);
    const line = (id, login, usd) => ({ id, user: user(login), author_association: "MEMBER", body: `<!-- pendulum:7:decisions:dispatcher -->\n${decisionSpendMarker({ date: today, calls: 1, usd })}`, updated_at: new Date().toISOString() });
    const comments = [line(1, "viewer", 5), line(2, "dev", 0.25)];
    setVerified(REPO.full, "viewer", WRITE_PERMISSIONS.has("read"));
    setVerified(REPO.full, "dev", WRITE_PERMISSIONS.has("write"));
    assert.equal(localSpendOf(comments, today).usd, 0.25);
  }));

test("#605: a writer's own line comment goes to the finding check as a maintainer's, its body still fenced", () => {
  const tag = "t".repeat(16);
  const input = findingInput({ repo: "acme/app", prNumber: 12, finding: { id: 5, path: "src/a.ts", line: 3, body: "Rename this.", writer: "dev" }, reply: "Renamed.", diff: "" }, tag);
  assert.match(input, /^Finding by dev, a maintainer \(someone with write access to the repository\), at src\/a\.ts:3:\n<<<BEGIN t{16}>>>\nRename this\.\n<<<END t{16}>>>$/m);
  assert.doesNotMatch(input, /Pendulum's reviewer/);
  assert.match(findingInput({ repo: "acme/app", prNumber: 12, finding: { id: 6, path: "src/a.ts", line: 3, body: "x" }, reply: "y", diff: "" }, tag), /^Finding by Pendulum's reviewer, at /m);
});

test("#607: a pinned maintainer is trusted for decisions by id, but the finish card counts their records only on GitHub's answer, as the report does: their permission is read", () =>
  trusting(() => {
    const c = { id: 1, user: { login: "keeper", id: 77, type: "User" }, author_association: "MEMBER", body: "hi" };
    setMaintainers(REPO.full, ["keeper#77"]);
    assert.deepEqual(unverifiedAuthors(REPO.full, [c]), ["keeper"], "read, as the report reads it");
    setVerified(REPO.full, "keeper", WRITE_PERMISSIONS.has("read"));
    assert.equal(pushAuthor(c), true, "a pinned maintainer still decides");
    assert.equal(githubWriter(c), false, "no writer by GitHub's answer: the card counts nothing of theirs");
  }));

test("#605: the permission reads count write, maintain and admin only, take a read of the bound first, and a failed one fails closed", () => {
  assert.deepEqual([...WRITE_PERMISSIONS].sort(), ["admin", "maintain", "write"]);
  // verifyAuthors (github.mjs) wires the logic.mjs decisions above to GitHub's reads: one read per login it lists, each
  // taken from the bound first, its answer or its failure recorded.
  const src = readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "github.mjs"), "utf8");
  const fn = src.slice(src.indexOf("export async function verifyAuthors("), src.indexOf("export async function collaboratorPermission("));
  const at = (x) => fn.indexOf(x);
  assert.ok(at("for (const login of unverifiedAuthors(repo.full, items)) {") > 0);
  assert.ok(at("const take = takeAuthorRead(repo.full, login);") > 0 && at("if (take !== true) {") > at("const take = takeAuthorRead("));
  assert.ok(at("collaboratorPermission(repo, login, opts).then(") > at("if (take !== true) {"), "the read comes after the bound's take");
  assert.match(fn, /\(p\) => setVerified\(repo\.full, login, WRITE_PERMISSIONS\.has\(p\)\),\n\s+\(e\) => \{\n\s+setReadFailed\(repo\.full, login\);/);
});
