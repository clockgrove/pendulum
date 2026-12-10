import assert from "node:assert/strict";
import { test } from "node:test";
import { check, code } from "../src/rules/title-required.mjs";

test("title-required: a blank or missing title breaks it, any other passes", () => {
  assert.equal(code, "TITLE_REQUIRED");
  assert.equal(check({ title: " " }), "title is required");
  assert.equal(check({}), "title is required");
  assert.equal(check({ title: "x" }), null);
});
