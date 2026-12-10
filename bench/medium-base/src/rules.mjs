// The rules a note meets before notes.add() stores it: every module in src/rules/ (discover.mjs), each exporting
// `code` and `check(note)`, which returns why the note breaks the rule, or null.
import { loadAll } from "./discover.mjs";

/** Throws the first broken rule's reason with that rule's `code`, rules in file-name order; returns when all pass. */
export async function enforce(note) {
  for (const rule of await loadAll("rules")) {
    const reason = rule.check(note);
    if (reason) throw Object.assign(new Error(reason), { code: rule.code });
  }
}
