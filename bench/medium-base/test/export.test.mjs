import assert from "node:assert/strict";
import { test } from "node:test";
import { format as json } from "../src/export/json.mjs";
import { format as table } from "../src/export/table.mjs";

const rows = [
  { id: 2, title: "second", tags: [] },
  { id: 1, title: "first", tags: ["x", "y"] },
];

test("json: the rows as one array of id, title and tags", () => {
  assert.equal(json(rows), '[{"id":2,"title":"second","tags":[]},{"id":1,"title":"first","tags":["x","y"]}]');
  assert.equal(json([]), "[]");
});

test("table: one line per row, no trailing newline", () => {
  assert.equal(table(rows), "#2 second []\n#1 first [x, y]");
  assert.equal(table([]), "");
});
