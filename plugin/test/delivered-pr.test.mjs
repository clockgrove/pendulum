import "./temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RETRY, markReady, ownHeadPrs } from "../scripts/lib/github.mjs";
import { blockedLine } from "../scripts/lib/session.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";

RETRY.sleep = async () => {};

test("#261: a PR marked ready is returned as delivered, so a later Block in the same exit says it was delivered", async () => {
  // An API that never answers: a ready PR needs no request, and a draft one whose mark fails is never delivered.
  const saved = process.env.GITHUB_API_URL;
  process.env.GITHUB_API_URL = "http://127.0.0.1:9";
  try {
    const repo = { owner: "acme", name: "app", full: "acme/app" };
    const ready = await markReady(repo, { number: 9, draft: false, title: "t" }, { token: "t" });
    assert.deepEqual(ready, { number: 9, draft: false, title: "t" });
    await assert.rejects(markReady(repo, { number: 9, draft: true, title: "t" }, { token: "t" }));
    // The Blocked notice: delivered is an open PR out of draft, as applyExit reads it.
    const src = readFileSync(join(import.meta.dirname, "..", "scripts", "lib", "session.mjs"), "utf8");
    assert.match(src, /\n {4}const delivered = pr\?\.draft === false;\n/);
    const line = (pr) => blockedLine({ issue: 7, pr, stage: "review", reason: "x", delivered: pr.draft === false });
    assert.match(line(ready), / — PR #9 was delivered; it is a draft until this is fixed\./);
    assert.match(line({ number: 9, draft: true }), / — PR #9 is a draft with what exists\./);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_API_URL;
    else process.env.GITHUB_API_URL = saved;
  }
});

test("#1375: a lookup by branch takes only PRs whose head is in the repository itself, never another repository's of the same owner and branch name", () => {
  const repo = { full: "acme/app", owner: "acme" };
  const pr = (number, full_name) => ({ number, head: { ref: "pendulum/7", repo: full_name === null ? null : { full_name } } });
  // GitHub's `pulls?head=acme:pendulum/7`, newest first: acme's other repository's PR, a deleted head repository's, then this one's.
  const listed = [pr(12, "acme/app-fork"), pr(11, null), pr(10, "Acme/App")];
  assert.deepEqual(ownHeadPrs(repo, listed).map((p) => p.number), [10]);
  assert.deepEqual(ownHeadPrs(repo, null), []);
});
