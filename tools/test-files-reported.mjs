// A reporter for `node --test` that fails the run when a test file it started did not report to its end (#980). Each
// file runs in a process of its own, whose last event is the file's own test:summary. A file that exits before its
// tests end (process.exit(0) in one of them, or before the first), is killed, crashes before reporting, or whose report
// is cut short (--test-force-exit dropping what its stdout had not written yet) sends none, and the runner can still
// count it passed and leave its tests out of the totals with no failure. Runs beside the visible reporter:
//   node --test ... --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./tools/test-files-reported.mjs --test-reporter-destination=stderr <files>
// With --test-shard, the runner starts only its slice's files, so those are the ones checked.
/** @public Node loads it by its path (--test-reporter); no file imports it. */
export default async function* testFilesReported(source) {
  const started = new Set();
  const reported = new Set();
  for await (const { type, data } of source) {
    // The runner's own events for a file name it in `file`; its process's events also carry `entryFile` (a test
    // defined in a module the file imports names that module in `file`).
    const file = data?.entryFile ?? data?.file;
    if (!file) continue;
    if (type === "test:enqueue" && data.nesting === 0) started.add(file);
    else if (type === "test:summary") reported.add(file);
  }
  const missing = [...started].filter((f) => !reported.has(f)).sort();
  if (!missing.length) return;
  process.exitCode = 1;
  yield `\n✖ ${missing.length} of ${started.size} test files ended without reporting to their end (exited early, killed, crashed, or the report was cut short), so their tests are not all in the totals:\n${missing.map((f) => `  ${f}\n`).join("")}`;
}
