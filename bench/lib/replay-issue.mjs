// replay-issue.mjs: the issue body review-replay.mjs gives the reviewer for one record, and how its comments are scored.
import { findingMark } from "../../plugin/scripts/lib/logic.mjs";

/**
 * An Objective's shown blocks as Markdown, each heading one level down. A heading whose text is exactly
 * `Acceptance` reads `Objective acceptance`: only the Work Item's own criteria are the issue's acceptance entries.
 */
export function objectiveMarkdown(blocks = []) {
  const lines = [];
  for (const b of blocks) {
    if (b.kind === "heading") {
      const text = String(b.text ?? "").trim().toLowerCase() === "acceptance" ? "Objective acceptance" : b.text;
      lines.push(`${"#".repeat(Math.min(6, (b.level ?? 2) + 1))} ${text}`);
    } else if (b.kind === "text") lines.push(b.text);
    else if (b.kind === "list" && Array.isArray(b.items)) lines.push(...b.items.map((i) => `- ${typeof i === "string" ? i : i.text ?? JSON.stringify(i)}`));
  }
  return lines.join("\n\n");
}

/**
 * The issue body for one record: the Objective's text, then the Work Item's criteria as numbered entries under the
 * exact `## Acceptance` heading Pendulum's issues use (logic.mjs acceptanceEntries), so the reviewer gets them by id.
 */
export function replayIssueBody({ blocks = [], item, criteria = [] }) {
  const acceptance = criteria.map((c, i) => `${i + 1}. ${c}`).join("\n");
  return `${objectiveMarkdown(blocks)}\n\n## Acceptance\n\nThis Work Item: ${item}.\n\n${acceptance}\n`;
}

/**
 * HIT/NOISE for one record (`r`, with its labels) from the comments Pendulum would post (`result.comments`, handoff.mjs
 * reviewPost, which never holds its placeholder): a labelled defect is a HIT when a comment's record names one of its
 * criteria as its entry (findingLine `entry`, the 1-based number replayIssueBody gives it) or the comment sits on a file
 * the defect's evidence names; every other comment is NOISE. The comment's own words decide nothing.
 */
export function replayScore(r, result) {
  const entryOf = (c) => Number(findingMark(c)?.entry);
  const files = (defect) => [...String(defect.evidence ?? "").matchAll(/([\w./-]+\.(?:ts|tsx|mjs|js|md|json|sql|yml|yaml))/g)].map((m) => m[1]);
  const defects = r.labels?.defects ?? [];
  const hits = [];
  const matched = new Set();
  for (const d of defects) {
    const wanted = new Set((d.criteria ?? []).filter((c) => typeof c === "number").map((c) => c + 1));
    const names = files(d);
    const by = result.comments.filter((c, i) => {
      const named = wanted.has(entryOf(c));
      const onFile = names.some((f) => c.path === f || c.path.endsWith(`/${f}`) || f.endsWith(`/${c.path}`));
      if (named || onFile) matched.add(i);
      return named || onFile;
    });
    hits.push({ defect: d.id, hit: by.length > 0, by: by.map((c) => `${c.path}:${c.line}`) });
  }
  const noise = result.comments.filter((c, i) => !matched.has(i));
  return { defects: defects.length, hits: hits.filter((h) => h.hit).length, detail: hits, comments: result.comments.length, noise: noise.length, noiseBodies: noise.map((c) => `${c.path}:${c.line} ${c.body.slice(0, 120)}`) };
}
