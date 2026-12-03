// #405: every GitHub call of a stage carries the current token. A 401 on an App installation token GitHub has just made
// sends the same token again (GitHub's delay); any other gets one refresh and one retry; each is named in the log. The
// agent's token file is replaced whole. github.mjs's real refreshedOn401 and currentToken, driven with GitHub's 401 as a
// thrown value and a getter as TokenKeeper gives it (token-keeper.mjs); the keeper's own expiry read on GitHub's clock;
// the real hand-off writer.
import "./temp.mjs";
import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PROPAGATION, RETRY, currentToken, readGitHubClock, refreshedOn401, rest } from "../scripts/lib/github.mjs";
import { logTo } from "../scripts/lib/inputs.mjs";
import { TokenKeeper } from "../scripts/lib/token-keeper.mjs";

const slept = [];
RETRY.sleep = async (ms) => {
  slept.push(ms);
};
const TEN_MIN = 10 * 60_000;
const BAD = () => Object.assign(new Error("HTTP 401 Bad credentials"), { status: 401 });

/**
 * A minted App token's getter, as TokenKeeper's `getter` gives one: ghs_1, minted `age` ms ago; each `refresh()` mints
 * the next (counted in `minted`), made `mintAge` ms before it is handed over.
 */
function getterOf({ age = TEN_MIN, expired = () => false, mintAge = 0 } = {}) {
  const at = { token: "ghs_1", minted: 1, mintedAt: Date.now() - age };
  const get = () => at.token;
  get.refresh = async () => {
    at.minted += 1;
    at.token = `ghs_${at.minted}`;
    at.mintedAt = Date.now() - mintAge;
  };
  get.mintedAt = (t) => (t === at.token ? at.mintedAt : null);
  get.expired = expired;
  return { get, at };
}

/**
 * refreshedOn401 around a call GitHub answers by `answer(token, n)` (a value, or a thrown 401): `{value, error, sent}`,
 * `sent` the token of each try, as rest sends it (currentToken, per try); log lines in `lines`.
 */
async function callWith(token, answer) {
  const sent = [];
  const lines = [];
  let last = { token: null, at: 0 };
  slept.length = 0;
  logTo({ write: (s) => lines.push(String(s)) });
  try {
    const value = await refreshedOn401("DELETE /repos/o/r/issues/12/labels/x", token, () => last, async () => {
      last = { token: await currentToken(token), at: Date.now() };
      sent.push(last.token);
      return answer(last.token, sent.length);
    });
    return { value, sent, lines };
  } catch (error) {
    return { error, sent, lines };
  } finally {
    logTo(null);
  }
}

const said = (lines, re) => assert.ok(lines.some((l) => re.test(l)), lines.join(""));

test("#405: a 401 is refreshed once, and only on a minted App token: a second 401 is the call's failure, a fixed token's is at once", async () => {
  // GitHub refuses every token: one refresh, the new token's delay waited for, then the 401 stands.
  const { get, at } = getterOf();
  const r = await callWith(get, () => {
    throw BAD();
  });
  assert.equal(r.error?.status, 401);
  assert.equal(at.minted, 2, "one refresh, no more");
  assert.deepEqual(r.sent, ["ghs_1", ...Array(PROPAGATION.tries + 1).fill("ghs_2")], "the old token, then the new one through GitHub's delay");
  assert.deepEqual(slept, [1000, 2000, 3000]);
  said(r.lines, /HTTP 401 on the App installation token; refreshed it, trying once more/);
  // A new token past GitHub's delay refused too: the 401 stands, with no second refresh.
  const late = getterOf({ mintAge: TEN_MIN });
  const once = await callWith(late.get, (t, n) => {
    if (n > 3) return "a third try";
    throw BAD();
  });
  assert.deepEqual([once.error?.status, once.sent, late.at.minted], [401, ["ghs_1", "ghs_2"], 2]);
  // A token GitHub takes after the refresh: the call's answer.
  const ok = getterOf();
  const r2 = await callWith(ok.get, (t) => {
    if (t === "ghs_1") throw BAD();
    return "done";
  });
  assert.deepEqual([r2.value, r2.sent], ["done", ["ghs_1", "ghs_2"]]);
  // A token the keeper was given (local mode's, a launcher's) cannot be refreshed here: one request, no mint.
  const fixed = await new TokenKeeper({ fixedToken: "github_pat_x", owner: "o", repo: "r" }).start();
  const r3 = await callWith(fixed.getter, () => {
    throw BAD();
  });
  assert.deepEqual([r3.error?.status, r3.sent], [401, ["github_pat_x"]]);
});

test("#405: a token refreshed while a call was in flight is the retry's, with no second mint; a token at its expiry on GitHub's clock is refreshed before the call", async () => {
  // The keeper's timer refreshes while a request with the older token is in flight; GitHub refuses that one.
  const { get, at } = getterOf();
  const r = await callWith(get, async (t, n) => {
    if (n === 1) {
      await get.refresh();
      throw BAD();
    }
    return t;
  });
  assert.deepEqual([r.value, r.sent, at.minted], ["ghs_2", ["ghs_1", "ghs_2"], 2], "the timer's mint only");
  said(r.lines, /HTTP 401 on the App installation token; it was refreshed meanwhile, trying once more/);
  // A getter at its expiry is refreshed before the call goes.
  const old = getterOf({ expired: () => true });
  const r2 = await callWith(old.get, (t) => t);
  assert.deepEqual([r2.value, old.at.minted], ["ghs_2", 2]);
  // The keeper's expiry is read on GitHub's clock (its answers' Date header), 10 minutes ahead of this machine's: a token
  // whose expires_at is 10.5 minutes ahead here has 30 s left there, so it is at its expiry; 12 minutes ahead is not.
  const keeper = new TokenKeeper({ appId: "1", privateKey: "k", owner: "o", repo: "r" });
  try {
    readGitHubClock(new Date(Date.now() + TEN_MIN).toUTCString());
    keeper.expiresAt = Date.now() + TEN_MIN + 30_000;
    assert.equal(keeper.getter.expired(), true);
    keeper.expiresAt = Date.now() + TEN_MIN + 2 * 60_000;
    assert.equal(keeper.getter.expired(), false);
    readGitHubClock("not a date");
    assert.equal(keeper.getter.expired(), false, "no Date header changes nothing");
  } finally {
    readGitHubClock(new Date().toUTCString());
  }
  keeper.expiresAt = Date.now() + TEN_MIN + 30_000;
  assert.equal(keeper.getter.expired(), false, "on this machine's clock again, 10.5 minutes left");
});

test("#405: rest and graphql send each try with currentToken, read GitHub's clock from each answer and go through refreshedOn401", () => {
  const src = readFileSync(fileURLToPath(new URL("../scripts/lib/github.mjs", import.meta.url)), "utf8");
  const body = (name) => src.slice(src.indexOf(`export async function ${name}(`), src.indexOf("\n}\n", src.indexOf(`export async function ${name}(`)));
  for (const name of ["rest", "graphql"]) {
    assert.match(body(name), /sent = \{ token: await currentToken\(token\), at: Date\.now\(\) \}/, name);
    assert.match(body(name), /await refreshedOn401\([^,]+, token, \(\) => sent, /, name);
  }
  assert.match(body("rest"), /readGitHubClock\(r\.headers\.get\("date"\)\)/);
});

test("#405: a stage's request options passed as the token itself are refused before any request", async () => {
  await assert.rejects(rest("repos/o/r/issues/12/labels/x", { method: "DELETE", token: { token: () => "ghs_1", notice: null } }), TypeError);
  await assert.rejects(rest("repos/o/r", { token: () => ({ token: "ghs_1" }) }), TypeError);
});

test("#405: the agent's token file is replaced whole: a reader that opened the old one reads it all, the path gives the new one, nothing else is left", async () => {
  const { putFiles } = await import("../scripts/lib/handoff.mjs");
  const { readTokenFiles } = await import("../scripts/lib/agent.mjs");
  const home = mkdtempSync(join(tmpdir(), "pendulum-agent-home-"));
  mkdirSync(join(home, ".pendulum"));
  const file = join(home, ".pendulum", "read-token");
  writeFileSync(file, "ghs_old_read_token\n");
  const before = statSync(file).ino;
  // A reader mid-read (git's credential helper running `cat`) holds the old file open.
  const fd = openSync(file, "r");
  try {
    const replace = Object.fromEntries(Object.entries(readTokenFiles(home, "ghs_new_read_token").files).map(([k, text]) => [k, { text, replace: true }]));
    await putFiles(home, replace, { PATH: process.env.PATH });
    const buf = Buffer.alloc(64);
    const n = readSync(fd, buf, 0, 64, 0);
    assert.equal(buf.subarray(0, n).toString(), "ghs_old_read_token\n", "the open reader sees the old token whole, never a cut or empty one");
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(file, "utf8"), "ghs_new_read_token\n");
  assert.notEqual(statSync(file).ino, before, "a new file renamed over the old");
  assert.deepEqual(readdirSync(join(home, ".pendulum")), ["read-token"], "no temporary file is left");
  assert.match(readFileSync(join(home, ".config", "gh", "hosts.yml"), "utf8"), /oauth_token: ghs_new_read_token/);
});
