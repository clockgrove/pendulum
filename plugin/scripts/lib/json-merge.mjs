// #1182: two branches that each add a key to the same JSON object, or an entry at the end of the same JSON array, at the
// same place conflict to git's line merge. Their three-way merge on the parsed values has no conflict, so it is done
// here, written as git's lines of both sides (ours first) and kept only when that text parses to exactly the merged
// value. Nothing here reads what a key or a value says: the values are compared whole.
import { isDeepStrictEqual } from "node:util";
import { conflictMerge } from "./sentences.mjs";

const ABSENT = Symbol("absent");
const CONFLICT = Symbol("conflict");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => a === b || (a !== ABSENT && b !== ABSENT && isDeepStrictEqual(a, b));
const at = (v, k) => (isObject(v) && Object.hasOwn(v, k) ? v[k] : ABSENT);

/**
 * The three-way merge of parsed JSON values (ABSENT for a key a side does not have): a side that changed nothing takes
 * the other's; objects merge key by key, ours' keys in order and then those only theirs has; arrays both sides only
 * appended to merge as ours with theirs' new entries after. With `removals` (keepsBoth), an array of entries all
 * different, from which each side only took entries out, merges as the base without the entries either took out.
 * CONFLICT for anything else both sides changed.
 */
export function mergeValues(base, ours, theirs, { removals = false } = {}) {
  if (same(ours, theirs)) return ours;
  if (same(base, ours)) return theirs;
  if (same(base, theirs)) return ours;
  if (isObject(base) && isObject(ours) && isObject(theirs)) {
    const out = {};
    for (const k of [...Object.keys(ours), ...Object.keys(theirs).filter((k) => !Object.hasOwn(ours, k))]) {
      const v = mergeValues(at(base, k), at(ours, k), at(theirs, k), { removals });
      if (v === CONFLICT) return CONFLICT;
      if (v !== ABSENT) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  const prefix = (a) => Array.isArray(a) && a.length >= base.length && isDeepStrictEqual(a.slice(0, base.length), base);
  if (Array.isArray(base) && prefix(ours) && prefix(theirs)) return [...ours, ...theirs.slice(base.length)];
  if (removals && [base, ours, theirs].every(Array.isArray)) {
    // Each entry by its JSON text: the base's all different, and each side the base's entries it kept, in order.
    const key = (v) => JSON.stringify(v);
    const all = base.map(key);
    const kept = (a) => {
      const has = new Set(a.map(key));
      return has.size === a.length && isDeepStrictEqual(base.filter((v) => has.has(key(v))), a) ? has : null;
    };
    const [o, t] = [kept(ours), kept(theirs)];
    if (new Set(all).size === all.length && o && t) return base.filter((v) => o.has(key(v)) && t.has(key(v)));
  }
  return CONFLICT;
}

/**
 * Whether `merged` (a value in a merge) holds both sides' change to a value: it is the sides' merge (mergeValues, array
 * removals too) where they have one; else, of objects, key by key (a base with no such value is an empty one's), so
 * two objects both sides added hold when the merge has every key either brings. A key both sides gave different
 * values is never held, whatever the merge has there (#1458): which one stands is a choice, the question's.
 */
function holdsBoth(base, ours, theirs, merged) {
  const value = mergeValues(base, ours, theirs, { removals: true });
  if (value !== CONFLICT) return same(merged, value);
  return (base === ABSENT || isObject(base)) && [ours, theirs, merged].every(isObject) && [...new Set([ours, theirs, merged].flatMap(Object.keys))].every((k) => holdsBoth(at(base, k), at(ours, k), at(theirs, k), at(merged, k)));
}

/** The three sides' and the merge's values, or null: each text parses; a base of "" (no file, or an empty one) has no value. */
const valuesOf = ({ base, ours, theirs, merged }) => {
  const [b, o, t, m] = [base, ours, theirs, merged].map((x) => (typeof x === "string" ? parse(x) : null));
  return !o || !t || !m || (!b && base !== "") ? null : { base: b ? b.value : ABSENT, ours: o.value, theirs: t.value, merged: m.value };
};

/**
 * Whether `merged` (a file's text in a merge) holds both sides' change to a JSON file (holdsBoth): the sides' and the
 * merge's texts parse, and so does the base's, or it is "" (as when both sides added the file). Values only: key order
 * within an object and the text's layout are not compared.
 */
export function keepsBoth(texts) {
  const v = valuesOf(texts);
  return !!v && holdsBoth(v.base, v.ours, v.theirs, v.merged);
}

/**
 * #1458: the keys of a JSON file both sides set to different values, each {key, ours, theirs, merged}: `key` the names
 * from the top down to it, then each side's value and the merge's (`merged` left out when the merge has no such key).
 * A key only one side changed, or both set alike, is none; objects are read key by key. [] when there is none or a
 * text does not parse (keepsBoth's reading). What a question about the file is shown, which decides nothing.
 */
export const bothSet = (texts) => clashing(valuesOf(texts)).filter((k) => Object.hasOwn(k, "ours") && Object.hasOwn(k, "theirs")).map(({ base, ...k }) => k);

/**
 * #1571: the keys of a JSON file whose value a merge had to choose: bothSet's, and those one side
 * deleted and the other changed (`ours` or `theirs` left out), each with the base's value (`base`, left out when it had
 * none), but for one whose value in the merge holds both sides' change (holdsBoth: entries both sides
 * appended to one list). Null when a text does not parse, so that no key could be read.
 */
export function clashingKeys(texts) {
  const v = valuesOf(texts);
  // Either side's appended entries may come first.
  const held = (k, order) => holdsBoth(...order.map((n) => at(k, n)));
  return v && clashing(v).filter((k) => !held(k, ["base", "ours", "theirs", "merged"]) && !held(k, ["base", "theirs", "ours", "merged"]));
}

/**
 * #1576: whether `merged`, one JSON file made of two both sides added, holds every key either side's brings, and as that
 * side has it where the other does not set it: whatever is left is clashingKeys'. False when a text does not parse.
 */
export function keepsEach({ ours, theirs, merged }) {
  const v = valuesOf({ base: "", ours, theirs, merged });
  const held = (o, t, m) => {
    if (o === ABSENT || t === ABSENT || same(o, t)) return same(o === ABSENT ? t : o, m);
    return ![o, t].every(isObject) || (isObject(m) && [...new Set([...Object.keys(o), ...Object.keys(t)])].every((k) => held(at(o, k), at(t, k), at(m, k))));
  };
  return !!v && held(v.ours, v.theirs, v.merged);
}

/** Whether two parsed JSON values are the same. */
export const sameValue = (a, b) => isDeepStrictEqual(a, b);

/** clashingKeys' keys of the sides' values `v` (valuesOf; null: none), before what the merge holds is read. */
function clashing(v) {
  const out = [];
  const walk = (key, base, ours, theirs, merged) => {
    if (same(ours, theirs) || same(base, ours) || same(base, theirs)) return;
    if ((base === ABSENT || isObject(base)) && isObject(ours) && isObject(theirs)) for (const k of new Set([...Object.keys(ours), ...Object.keys(theirs)])) walk([...key, k], at(base, k), at(ours, k), at(theirs, k), at(merged, k));
    else out.push({ key, ...(base === ABSENT ? {} : { base }), ...(ours === ABSENT ? {} : { ours }), ...(theirs === ABSENT ? {} : { theirs }), ...(merged === ABSENT ? {} : { merged }) });
  };
  if (v) walk([], v.base, v.ours, v.theirs, v.merged);
  return out;
}

const parse = (text) => {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return null;
  }
};

/**
 * The merge of three JSON texts git's line merge conflicts on, or null: when each parses and their values merge
 * (mergeValues), each of git's conflicts is written as git's lines of both sides. Where the base has no line there (both
 * sides inserted at one place), ours' lines and then theirs'. Else the lines both sides begin with, which stand for the
 * base's, then ours' other lines and theirs': where both sides changed the base's last line there the same way before
 * appending (a comma added to what was the last entry), ours' last line gets that change too, so theirs' lines follow
 * it as they followed it. The text is the result only when it parses to exactly the merged value; else null.
 */
export async function jsonMerge({ ours, base, theirs, dir }) {
  const sides = [ours, base, theirs].map((t) => parse(String(t ?? "")));
  if (sides.includes(null)) return null;
  const value = mergeValues(sides[1].value, sides[0].value, sides[2].value);
  if (value === CONFLICT || value === ABSENT) return null;
  // A line without its break.
  const body = (l) => (l.at(-1) === "\n" ? l.slice(0, -1) : l);
  const text = await conflictMerge({ ours, base, theirs, dir }, async (c) => {
    if (!c.base.length) return [...c.ours, ...c.theirs].join("");
    let p = 0;
    while (p < c.ours.length && p < c.theirs.length && c.ours[p] === c.theirs[p]) p += 1;
    if (!p) return null;
    const own = c.ours.slice(p);
    const [was, now] = [body(c.base.at(-1)), body(c.ours[p - 1])];
    if (own.length && now.length > was.length && now.startsWith(was)) {
      const l = own.at(-1);
      own[own.length - 1] = `${body(l)}${now.slice(was.length)}${l.slice(body(l).length)}`;
    }
    return [...c.ours.slice(0, p), ...own, ...c.theirs.slice(p)].join("");
  });
  if (text === null) return null;
  const got = parse(text);
  return got && isDeepStrictEqual(got.value, value) ? text : null;
}
