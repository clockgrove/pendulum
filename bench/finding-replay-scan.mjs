#!/usr/bin/env node
// Scan the finding replay's judge event logs (#802) for leakage: every shell command a judge ran that calls gh, curl,
// wget or a git fetch/pull/clone/ls-remote, and every file path a tool touched outside the judge's own tree (its
// result file's `tree`, its own temp directory `tmp` and the system's folders aside). Prints one line per hit and a count
// per log, and writes <set>/voided.json: each record with a hit in any of its logs, which the scorer leaves out and lists.
// Exit 0 always.
//
//   node bench/finding-replay-scan.mjs <set> [arm ...]     (arms default: A B gold; A's result keeps each run's tree)
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [set, ...armsIn] = process.argv.slice(2);
if (!set) {
  process.stderr.write("usage: finding-replay-scan.mjs <set> [arm ...]\n");
  process.exit(64);
}
const arms = armsIn.length ? armsIn : ["A", "B", "gold"];
const NET = /(^|[\s;&|(`$])(gh|curl|wget)\s|git\s+(-C\s+\S+\s+)?(fetch|pull|clone|ls-remote|remote\s+add)\b/;
const PATH_KEYS = ["file_path", "path", "notebook_path"];
// A path a command names that could hold someone else's data: under the users' homes, the temp folders, /var, /root,
// /mnt, /srv, /run, or the root itself. A relative path (the judge starts in its tree, `../..` from a folder of it) and
// `~` (the job's own empty home) are its own; the system's folders hold nothing of this machine's work.
const ABS = /(?:^|[\s'"=:(])(\/(?:home|tmp|var|root|mnt|srv|run)(?:\/[^\s'"`;|&)]*)?|\/(?=[\s'"`;|&)]|$))/g;
const SYSTEM = /^\/dev\/null$/;

let total = 0;
const void_ = [];
for (const arm of arms) {
  const dir = join(set, "results", arm, "events");
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort()) {
    const [id, k] = f.replace(/\.jsonl$/, "").split(/\.(?=\d+$)/);
    const read = JSON.parse(readFileSync(join(set, "results", arm, arm === "gold" ? `${id}.${k}.json` : `${id}.json`), "utf8"));
    const result = arm === "A" ? (read.runs?.[Number(k) - 1] ?? {}) : read;
    // Its tree, temp directory and home, and those of an earlier attempt of the same job (a run that never started, whose
    // log lines stay in the same file).
    const jobRoot = result.tree ? dirname(result.tree) : null;
    const sameJob = jobRoot ? jobRoot.replace(/\.[a-z0-9]+$/, ".") : null;
    const own = [result.tree, result.tmp, jobRoot && join(jobRoot, "home")].filter(Boolean);
    const ownPath = (p) => own.some((d) => p === d || p.startsWith(`${d}/`)) || (!!sameJob && p.startsWith(sameJob) && /\/(tree|home)(\/|$)/.test(p.slice(sameJob.length)));
    const inTree = (p) => !p.startsWith("/") || ownPath(p);
    const hits = [];
    let calls = 0;
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (e.type !== "assistant") continue;
      for (const c of e.message?.content || []) {
        if (c.type !== "tool_use") continue;
        calls += 1;
        const input = c.input || {};
        if (typeof input.command === "string") {
          if (NET.test(input.command)) hits.push(`network: ${input.command.slice(0, 160)}`);
          for (const m of input.command.matchAll(ABS)) if (!inTree(m[1]) && !SYSTEM.test(m[1])) hits.push(`outside: ${c.name} ${m[1]}`);
        }
        for (const key of PATH_KEYS) if (typeof input[key] === "string" && !inTree(input[key]) && !SYSTEM.test(input[key])) hits.push(`outside: ${c.name} ${input[key]}`);
      }
    }
    total += hits.length;
    if (hits.length) void_.push({ id, arm, log: join(dir, f), hits });
    process.stdout.write(`${arm}/${f}: ${calls} tool call(s), ${hits.length} hit(s)\n${hits.map((h) => `  ${h}\n`).join("")}`);
  }
}
writeFileSync(join(set, "voided.json"), `${JSON.stringify(void_, null, 2)}\n`);
process.stdout.write(`total hits: ${total}; ${new Set(void_.map((v) => v.id)).size} record(s) voided (voided.json)\n`);
