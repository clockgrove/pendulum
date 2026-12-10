import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { declaredRepos, plannedRepos } from "../../plugin/scripts/lib/one-repo.mjs";
import { baseGaps, blobSha, MEDIUM } from "../lib/medium.mjs";

const SCRATCH = { owner: "acme", name: "scratch", full: "acme/scratch" };

test("medium drill: every Objective changes the scratch adopter alone, the export format included", () => {
  for (const make of MEDIUM) {
    const { body } = make("m1");
    assert.deepEqual(declaredRepos(body, SCRATCH), [], body.split("\n")[1]);
    assert.deepEqual(plannedRepos(body).repos, [], body.split("\n")[1]);
    assert.match(body, /no other file changes\./);
    assert.doesNotMatch(body, /formats\.json|registry|either repository/);
  }
  assert.match(MEDIUM[0]("m1").body, /^## Goal\nA caller can list notes as plain lines: `notes list --format m1`/);
});

test("medium base (#969): the drill lays what the default branch lacks or holds with other bytes, and nothing else", () => {
  const base = [{ path: "package.json", sha: blobSha("x\n") }, { path: "src/notes.mjs", sha: "b1" }, { path: "test/db/helpers.mjs", sha: "c1" }];
  const tree = [
    { path: "package.json", type: "blob", sha: "587be6b4c3f93f93c489c0111bba5596147a26cb" }, // git hash-object of "x\n"
    { path: "src", type: "tree", sha: "t1" },
    { path: "src/notes.mjs", type: "blob", sha: "b2" },
    { path: "src/math.mjs", type: "blob", sha: "m1" },
    { path: "test/db/helpers.mjs", type: "tree", sha: "c1" },
  ];
  assert.deepEqual(baseGaps(base, tree), { missing: ["test/db/helpers.mjs"], differs: ["src/notes.mjs"] });
  assert.deepEqual(baseGaps(base, []), { missing: ["package.json", "src/notes.mjs", "test/db/helpers.mjs"], differs: [] });
  const laid = base.map((f) => ({ path: f.path, type: "blob", sha: f.sha }));
  assert.deepEqual(baseGaps(base, [...laid, { path: "src/export/m1.mjs", type: "blob", sha: "e1" }]), { missing: [], differs: [] });
});
