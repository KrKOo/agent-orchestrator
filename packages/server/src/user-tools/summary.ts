// Plain text that tells the user what a tool call will do, before it runs. The server writes it from the stored call and
// the current state, never from what an agent says about it: the user decides on this text alone. So nothing in it is
// cut silently: a call whose summary gets longer than `SUMMARY_MAX` is refused.

/** Longest summary; longer calls are not proposed, as a cut one could hide what matters. */
export const SUMMARY_MAX = 50_000;
/** Longest name of an existing object; its id follows. */
const NAME_MAX = 120;
/** A changed value up to this length is shown as a whole, before and after. */
const WHOLE_MAX = 300;
/** Unchanged characters shown on both sides of a change in a longer value. */
const CONTEXT = 60;

/**
 * Characters without a glyph of their own: controls, line separators, and what renderers ignore or leave blank (variation
 * selectors, fillers, the empty braille pattern). Text can be hidden in them.
 */
const UNSEEN = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800`;
const UNSEEN_OR_SPACE = new RegExp(`[${UNSEEN}\\s]+`, "gu");
/** All of them and every space but the plain one. */
const UNSEEN_IN_VALUE = new RegExp(`[${UNSEEN}]|(?! )\\p{Zs}`, "gu");

/** `text` on one line, without unseen characters, which could fake further lines. */
export function plain(text: string): string {
  return text.replace(UNSEEN_OR_SPACE, " ").trim();
}

/** A name of an existing object, quoted and escaped, so that no name can end its own quotes; a cut is said behind them. */
export function quoted(name: string): string {
  const line = plain(name);
  return line.length <= NAME_MAX ? JSON.stringify(line) : `${JSON.stringify(line.slice(0, NAME_MAX))}… (${line.length - NAME_MAX} more characters)`;
}

/** Any argument or stored value in full, as JSON on one line; characters one cannot see are escaped. */
export function plainValue(value: unknown): string {
  if (value === undefined) return "(none)";
  return JSON.stringify(value).replace(UNSEEN_IN_VALUE, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

/** `"name" (id)`; names are written by users, agents and pull request authors, and ids of options by agents too. */
export function target(name: string, id: string): string {
  return `${quoted(name)} (${/^[\w.:-]+$/.test(id) ? id : plainValue(id)})`;
}

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const at = (path: string, key: string) => {
  const name = /^[\w-]+$/.test(key) ? key : plainValue(key);
  return path === "" ? name : `${path}.${name}`;
};

/** A new value in full, one `path: value` line per field, so that no long field hides the next one. */
export function describe(value: unknown, path = ""): string[] {
  const entries = isObject(value) ? Object.entries(value).filter(([, v]) => v !== undefined) : [...(byId(value) ?? [])];
  if (entries.length === 0) return [`${path}: ${plainValue(value)}`];
  return entries.flatMap(([key, v]) => describe(v, at(path, key)));
}

/** What differs between two values, one line per field; lists of objects with ids go by id. */
export function changes(before: object, after: object): string[] {
  const lines = compare(before, after, "");
  return lines.length === 0 ? ["No field changes."] : lines;
}

function compare(before: unknown, after: unknown, path: string): string[] {
  if (equal(before, after)) return [];
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => compare(before[key], after[key], at(path, key)));
  }
  const [a, b] = [byId(before), byId(after)];
  if (a && b) return compareLists(a, b, path);
  if (before === undefined) return describe(after, path);
  return compareValues(plainValue(before), plainValue(after), path);
}

/** Entries by id; null for anything but a list whose entries all have an id of their own. */
function byId(value: unknown): Map<string, unknown> | null {
  if (!Array.isArray(value)) return null;
  const map = new Map<string, unknown>();
  for (const v of value) if (isObject(v) && typeof v.id === "string") map.set(v.id, v);
  return map.size === value.length ? map : null;
}

function compareLists(a: Map<string, unknown>, b: Map<string, unknown>, path: string): string[] {
  const lines: string[] = [];
  for (const id of a.keys()) if (!b.has(id)) lines.push(`${path}: removes ${plainValue(id)}`);
  const [kept, now] = [[...a.keys()].filter((id) => b.has(id)), [...b.keys()].filter((id) => a.has(id))];
  if (!equal(kept, now)) lines.push(`${path}: new order ${plainValue([...b.keys()])}`);
  let previous: string | undefined;
  for (const [id, v] of b) {
    if (a.has(id)) lines.push(...compare(a.get(id), v, at(path, id)));
    else lines.push(`${path}: adds ${plainValue(id)} ${previous === undefined ? "as the first" : `after ${plainValue(previous)}`}`, ...describe(v, at(path, id)));
    previous = id;
  }
  return lines;
}

/** `old → new`; of long values only the part that differs, in full and with some text around it. */
function compareValues(old: string, next: string, path: string): string[] {
  if (old.length <= WHOLE_MAX && next.length <= WHOLE_MAX) return [`${path}: ${old} → ${next}`];
  const [a, b] = [[...old], [...next]];
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start++;
  let end = 0;
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const [first, last] = [Math.max(0, start - CONTEXT), Math.max(0, end - CONTEXT)];
  const part = (chars: string[]) => `${first > 0 ? "…" : ""}${chars.slice(first, chars.length - last).join("")}${last > 0 ? "…" : ""}`;
  return [
    `${path}: changes${first + last > 0 ? `; its first ${first} and last ${last} characters stay and are not shown` : ""}`,
    `  old: ${part(a)}`,
    `  new: ${part(b)}`,
  ];
}
