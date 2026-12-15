import "../../plugin/test/temp.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mediumBase } from "../lib/medium.mjs";
import { smallObjectives } from "../lib/small.mjs";

test("small drill (#973): each Objective builds on src/math.mjs and runs only scripts the bench template and the medium base both define", () => {
  // What the bench template (bench/fresh-repo/) holds: src/math.mjs's digit functions, and a package.json whose only script is `test`.
  const mathExports = ["digitSum", "digitCount", "reverseDigits", "digitMax", "digitMin", "digitalRoot", "leadingDigit"];
  const templateScripts = ["test"];
  const baseScripts = Object.keys(JSON.parse(mediumBase().find((f) => f.path === "package.json").content).scripts);
  for (const conflict of [false, true]) {
    for (const o of smallObjectives(6, "s", { conflict })) {
      assert.ok(o.uses.length && o.uses.every((u) => mathExports.includes(u)), o.title);
      for (const [, script] of o.body.matchAll(/`npm (?:run )?([\w:]+)`/g)) assert.ok(templateScripts.includes(script) && baseScripts.includes(script), `${o.title}: npm ${script}`);
    }
  }
});
