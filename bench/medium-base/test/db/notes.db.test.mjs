import assert from "node:assert/strict";
import { test } from "node:test";
import { run as listCommand } from "../../src/commands/list.mjs";
import { run as removeCommand } from "../../src/commands/remove.mjs";
import { run as similarCommand } from "../../src/commands/similar.mjs";
import { add, list } from "../../src/notes.mjs";
import { freshSchema } from "./helpers.mjs";

test("list() gives every note newest first", async (t) => {
  const client = await freshSchema(t);
  const a = await add(client, { title: "first", tags: ["x", "y"] });
  const b = await add(client, { title: "second" });
  assert.deepEqual(await list(client), [
    { id: b.id, title: "second", tags: [] },
    { id: a.id, title: "first", tags: ["x", "y"] },
  ]);
});

test("notes list --format json prints list() through the json export", async (t) => {
  const client = await freshSchema(t);
  const a = await add(client, { title: "only", tags: ["t"] });
  assert.equal(await listCommand(client, ["--format", "json"]), `[{"id":${a.id},"title":"only","tags":["t"]}]`);
});

test("add() refuses a blank title with TITLE_REQUIRED and stores nothing", async (t) => {
  const client = await freshSchema(t);
  await assert.rejects(add(client, { title: "  " }), { code: "TITLE_REQUIRED" });
  assert.deepEqual(await list(client), []);
});

test("notes remove deletes the note, then finds none", async (t) => {
  const client = await freshSchema(t);
  const a = await add(client, { title: "gone" });
  assert.equal(await removeCommand(client, [String(a.id)]), `removed #${a.id}`);
  assert.equal(await removeCommand(client, [String(a.id)]), `no note #${a.id}`);
});

test("notes similar: nearest first, ties by id, notes without an embedding left out, k caps the rows", async (t) => {
  const client = await freshSchema(t);
  const far = await add(client, { title: "far", embedding: [3, 4, 0] });
  const near = await add(client, { title: "near", embedding: [1, 0, 0] });
  const tie = await add(client, { title: "tie", embedding: [0, 1, 0] });
  await add(client, { title: "none" });
  assert.equal(await similarCommand(client, ["--embedding", "0,0,0", "--k", "2"]), `#${near.id} near (1.000)\n#${tie.id} tie (1.000)`);
  assert.equal(await similarCommand(client, ["--embedding", "0,0,0"]), `#${near.id} near (1.000)\n#${tie.id} tie (1.000)\n#${far.id} far (5.000)`);
});
