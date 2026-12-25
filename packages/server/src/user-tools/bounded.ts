// Bounded tool results. A stored value too large for a result is cut in place, and every cut leaves a marker naming the
// `read_text` call that returns the rest. `read_text` pages through the exact value: a string as it is, anything else as
// its JSON text, addressed by the document it is stored in (`documents.ts`), a JSON pointer and a hash of that text.
import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Most characters of a tool result. */
export const RESULT_MAX = 50_000;

/**
 * Starts every cut marker, and is the key of the marker in a cut object. Plain ASCII without characters JSON escapes, so
 * `containsCut` finds it in serialized values and agents copy it unchanged.
 */
export const CUT_MARK = "[[orch-cut";

/** Longest pointer a marker names; what lies deeper or under very long keys is cut as part of its parent. */
const POINTER_MAX = 200;
/** Levels a cut descends before the rest of a value is cut as one JSON text. */
const DEPTH_MAX = 16;
/** Text shown next to a marker, at least; a value that would get less is left to its parent's marker. */
const PREVIEW_MIN = 40;

/** A value in a stored document: `source` names the document, `pointer` (RFC 6901) the place in it. */
export interface Address {
  source: string;
  pointer: string;
}

/** The text `read_text` pages through for `value`. */
export function textOf(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Identifies a text exactly: hashed as UTF-16, since UTF-8 maps all lone surrogates to one character. */
export function versionOf(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf16le")).digest("base64url").slice(0, 16);
}

/** `value` as the plain JSON it is serialized to (no `undefined`), so sizes and pointers match what is shown. */
export function toJson(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

/** Whether `value` holds a cut marker anywhere, keys included: it was copied from a result and is not complete. */
export function containsCut(value: unknown): boolean {
  return value !== undefined && JSON.stringify(value).includes(CUT_MARK);
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** End of the longest part of `text` from `start` that takes at most `room` characters inside a JSON string; never splits a surrogate pair. */
export function fitEnd(text: string, start: number, room: number): number {
  let at = start;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    const pair = isHigh(code) && at + 1 < text.length && isLow(text.charCodeAt(at + 1));
    let cost = 1;
    if (pair) cost = 2;
    else if (code === 0x22 || code === 0x5c || (code >= 0x08 && code <= 0x0d && code !== 0x0b)) cost = 2;
    else if (code < 0x20 || isHigh(code) || isLow(code)) cost = 6;
    if (cost > room) break;
    room -= cost;
    at += pair ? 2 : 1;
  }
  return at;
}

const jsonLength = (value: Json) => JSON.stringify(value).length;

function childPointer(pointer: string, key: string): string {
  return `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

/** The value at `pointer`, own properties only; undefined when there is none. */
export function valueAt(root: Json, pointer: string): Json | undefined {
  if (pointer === "") return root;
  if (!pointer.startsWith("/")) return undefined;
  let value: Json | undefined = root;
  for (const part of pointer.slice(1).split("/")) {
    if (value === null || typeof value !== "object") return undefined;
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(value) && !/^\d+$/.test(key)) return undefined;
    value = Object.hasOwn(value, key) ? (value as Record<string, Json>)[key] : undefined;
  }
  return value;
}

/** The marker for the part of `text` from `offset` on; `left` says what is missing. */
function marker(at: Address, text: string, offset: number, left: string): string {
  const call = JSON.stringify({ source: at.source, pointer: at.pointer, offset, version: versionOf(text) });
  return `${CUT_MARK}: ${left} left out; get the rest with read_text ${call}]]`;
}

/** Room any marker for `at` needs as a JSON string, for texts of any length. */
function markerRoom(at: Address): number {
  const call = JSON.stringify({ source: at.source, pointer: at.pointer, offset: 1e15, version: "x".repeat(16) });
  return jsonLength(`${CUT_MARK}: ${1e15} of ${1e15} characters of JSON left out; get the rest with read_text ${call}]]`);
}

/** The start of `value`'s text with a marker for the rest, within `room` (at least `markerRoom`) as a JSON string. */
function cutText(value: Json, at: Address, room: number): string {
  const text = textOf(value);
  const end = fitEnd(text, 0, room - markerRoom(at));
  const kind = typeof value === "string" ? "characters" : "characters of JSON";
  return text.slice(0, end) + marker(at, text, end, `${text.length - end} of ${text.length} ${kind}`);
}

/**
 * `value` in at most `room` characters of JSON (at least the length of one marker): whole when it fits, else its large
 * parts cut, small ones kept, and the entries there is no room for left out.
 */
export function bounded(value: Json, at: Address, room: number, depth = 0): Json {
  if (jsonLength(value) <= room) return value;
  if (value === null || typeof value !== "object" || depth >= DEPTH_MAX) return cutText(value, at, room);

  const isArray = Array.isArray(value);
  const keys = Object.keys(value);
  // `size`: the whole entry; `min`: what it takes at least, being cut. `frame`: its key and separators.
  const children: { key: string; child: Json; pointer: string; size: number; min: number; frame: number }[] = [];
  let used = 1;
  for (const key of keys) {
    const child = (value as Record<string, Json>)[key]!;
    const pointer = childPointer(at.pointer, key);
    const size = jsonLength(child);
    const min = pointer.length > POINTER_MAX ? size : Math.min(size, markerRoom({ ...at, pointer }) + PREVIEW_MIN);
    const frame = 1 + (isArray ? 0 : jsonLength(key) + 1);
    children.push({ key, child, pointer, size, min, frame });
    used += min + frame;
    // The others are left out anyway, and there may be very many.
    if (used > room) break;
  }
  const restKey = isArray ? null : unusedKey(value);
  if (used > room) {
    used += markerRoom(at) + 1 + (restKey === null ? 0 : jsonLength(restKey) + 1);
    while (used > room && children.length > 0) {
      const last = children.pop()!;
      used -= last.min + last.frame;
    }
    if (children.length === 0) return cutText(value, at, room);
  }
  const share = fairShare(children, room - used);
  const out = children.map((c): [string, Json] => {
    const childRoom = Math.max(c.min, share);
    return [c.key, c.size <= childRoom ? c.child : bounded(c.child, { ...at, pointer: c.pointer }, childRoom, depth + 1)];
  });
  if (children.length < keys.length) {
    const text = JSON.stringify(value);
    // Where the first entry left out starts in the JSON text.
    const offset = 1 + children.reduce((sum, c) => sum + c.size + c.frame, 0);
    const left = `${keys.length - children.length} of ${keys.length} ${isArray ? "items" : "fields"}`;
    out.push([restKey ?? "", marker(at, text, offset, left)]);
  }
  return isArray ? out.map(([, v]) => v) : (Object.fromEntries(out) as Json);
}

/** The largest size every child may grow to from its minimum so that `spare` covers the growth of all. */
function fairShare(children: { size: number; min: number }[], spare: number): number {
  let low = 0;
  let high = children.reduce((max, c) => Math.max(max, c.size), 0);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const growth = children.reduce((sum, c) => sum + Math.max(0, Math.min(c.size, mid) - c.min), 0);
    if (growth <= spare) low = mid;
    else high = mid - 1;
  }
  return low;
}

function unusedKey(value: object): string {
  let key = `${CUT_MARK}]]`;
  while (Object.hasOwn(value, key)) key += "]";
  return key;
}
