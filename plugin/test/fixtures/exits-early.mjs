// A test file whose process exits 0 before its test reports (#980): test-files-reported.test.mjs runs it.
import { test } from "node:test";

test("never reported", () => {});
process.exit(0);
