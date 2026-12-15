// The drill's small and conflict sets (bench/drill.mjs --set small|conflict): one-function additions over the digit
// functions a bench repository's src/math.mjs exports (bench/fresh-repo/), each in a module of its own, shaped as the scenarios' are
// (lib/scenarios.mjs mathObjective). They need only `npm test`, which the bench template and the medium base
// (bench/medium-base/) both define, so they hold whether or not the drill laid the medium base.
import { mathObjective } from "./scenarios.mjs";

/** The small set's shapes: the function's `base` name, what it returns, its exact cases `(fn)`, and the src/math.mjs functions it calls (`uses`). */
export const SMALL = [
  { base: "digitSumSquared", uses: ["digitSum"], goal: "the square of the digit sum of an integer's absolute value", cases: (f) => `\`${f}(0)\` returns 0, \`${f}(7)\` returns 49, \`${f}(123)\` returns 36 and \`${f}(-45)\` returns 81 (the sign is ignored)` },
  { base: "digitMaxPlusMin", uses: ["digitMax", "digitMin"], goal: "the largest decimal digit of an integer's absolute value plus its smallest", cases: (f) => `\`${f}(0)\` returns 0, \`${f}(7)\` returns 14, \`${f}(193)\` returns 10 and \`${f}(-52)\` returns 7 (the sign is ignored)` },
  { base: "hasEvenDigitCount", uses: ["digitCount"], goal: "whether an integer has an even number of decimal digits (0 has one)", cases: (f) => `\`${f}(0)\` returns false, \`${f}(7)\` returns false, \`${f}(12)\` returns true and \`${f}(-3051)\` returns true (the sign is ignored)` },
  { base: "plusReversed", uses: ["reverseDigits"], goal: "an integer plus its decimal digits reversed (reversing keeps the sign)", cases: (f) => `\`${f}(0)\` returns 0, \`${f}(7)\` returns 14, \`${f}(12)\` returns 33 and \`${f}(-305)\` returns -808` },
  { base: "leadingTimesCount", uses: ["leadingDigit", "digitCount"], goal: "the leading decimal digit of an integer times its number of decimal digits", cases: (f) => `\`${f}(0)\` returns 0, \`${f}(7)\` returns 7, \`${f}(4096)\` returns 16 and \`${f}(-52)\` returns 10 (the sign is ignored)` },
  { base: "digitalRootTwice", uses: ["digitalRoot"], goal: "twice the digital root of an integer", cases: (f) => `\`${f}(0)\` returns 0, \`${f}(9)\` returns 18, \`${f}(38)\` returns 4 and \`${f}(-1592)\` returns 16 (the sign is ignored)` },
];

const names = (list) => list.map((u) => `\`${u}\``).join(" and ");

/**
 * `count` Objectives of the small set, or with `conflict` of the conflict set (each also adds one line at the end of
 * README.md, so the second to merge conflicts and is sent back to rebase). Each function is its shape's `base` suffixed
 * `<stamp><i>`, so repeated drills never collide; `uses` names the src/math.mjs functions it calls.
 */
export const smallObjectives = (count, stamp, { conflict = false } = {}) =>
  Array.from({ length: count }, (_, i) => {
    const shape = SMALL[i % SMALL.length];
    const fn = `${shape.base}${stamp}${i}`;
    const set = conflict ? "conflict" : "small";
    const extra = [`\`src/${fn}.mjs\` imports ${names(shape.uses)} from \`src/math.mjs\` rather than repeating ${shape.uses.length > 1 ? "their" : "its"} digit loop.`];
    if (conflict) extra.push(`README.md gains one line at its end, the list item \`- ${fn}(n): ${shape.goal}\`, and no other README line changes. Another Objective filed with this one adds its own line at the same place: keep both when they meet.`);
    const o = mathObjective(fn, shape.goal, shape.cases(fn), { extra, also: conflict ? ["README.md"] : [], by: `the Pendulum adopter drill (bench/drill.mjs, ${set} set)` });
    return { ...o, title: conflict ? `${o.title} and list it in the README` : o.title, uses: shape.uses };
  });
