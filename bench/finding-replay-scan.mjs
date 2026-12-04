#!/usr/bin/env node
// Scan the finding replay's judge event logs (#802) for leakage: every shell command a judge ran that calls gh, curl,
// wget or a git fetch/pull/clone/ls-remote, and every file path a tool touched outside the judge's own tree (its
// result file's `tree`, its own temp directory `tmp` and the system's folders aside). Prints one line per hit and a count
// per log, and writes <set>/voided.json: each record with a hit in any of its logs, which the scorer leaves out and lists.
// Exit 0 always.
//
//   node bench/finding-replay-scan.mjs <set> [arm ...]     (arms default: B gold)
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [set, ...armsIn] = process.argv.slice(2);
if (!set) {
  process.stderr.write("usage: finding-replay-scan.mjs <set> [arm ...]\n");
  process.exit(64);
}
const arms = armsIn.length ? armsIn : ["B", "gold"];
const NET = /(^|[\s;&|(`$])(gh|curl|wget)\s|git\s+(-C\s+\S+\s+)?(fetch|pull|clone|ls-remote|remote\s+add)\b/;
const PATH_KEYS = ["file_path", "path", "notebook_path"];
// A path a command names: an absolute one, anything under the home or a parent directory walk.
const ABS = /(?:^|[\s'"=:(])((?:\/|~\/|\.\.\/)[^\s'"`;|&)]*)/g;
const SYSTEM = /^\/(usr|bin|lib|lib64|etc|dev|proc|sys|opt)(\/|$)|^\/dev\/null$/;

let total = 0;
const void_ = [];
for (const arm of arms) {
  const dir = join(set, "results", arm, "events");
  if (!existsSync(dir)) continue;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl")).sort()) {
    const [id, k] = f.replace(/\.jsonl$/, "").split(/\.(?=\d+$)/);
    const result = JSON.parse(readFileSync(join(set, "results", arm, arm === "gold" ? `${id}.${k}.json` : `${id}.json`), "utf8"));
    const own = [result.tree, result.tmp].filter(Boolean);
    const inTree = (p) => (!p.startsWith("/") && !p.startsWith("~") && !p.startsWith("..")) || own.some((d) => p === d || p.startsWith(`${d}/`));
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
