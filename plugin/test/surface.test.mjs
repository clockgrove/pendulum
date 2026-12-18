// docs/SURFACE.md is the list of every name an adopter or a user depends on (inputs, settings, secrets, labels, commands,
// markers, Block causes, schemas, App permissions, workflow jobs). tools/surface.mjs reads that list from the code; a
// name added, renamed or removed in the code fails here until the document is written again, where review sees it.
import "./temp.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SURFACE_DOC, surface } from "../../tools/surface.mjs";

test("docs/SURFACE.md lists the surface the code has", () => {
  const listed = readFileSync(join(import.meta.dirname, "..", "..", SURFACE_DOC), "utf8").replaceAll("\r\n", "\n");
  assert.equal(listed, surface(), "the code's surface changed without docs/SURFACE.md: run `node tools/surface.mjs --write`, and list a renamed or removed name in the release notes");
});
