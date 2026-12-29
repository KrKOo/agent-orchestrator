// Consolidates per-profile modelGuidance stored by installations before guidance became global (#163). Profiles are
// read oldest first, ties by profile id (the same order as the legacy recovery rows), identical notes are merged,
// conflicting notes are kept together in one bounded single-line field, and every owner (including the ownerless
// auth-mode-none user) gets its own global row. The original per-profile values are backed up in
// `model_guidance_legacy` before the fields are stripped, so notes that did not fit the bounded field or failed current
// validation remain recoverable. Legacy task snapshots are not touched: ModelPolicy still reads its own modelGuidance
// copy.
import { MODEL_GUIDANCE_TEXT_MAX, ModelGuidanceEntry, type ModelGuidanceList } from "@orch/protocol";
import { asc, eq } from "drizzle-orm";
import * as schema from "./db/schema";
import type { Db } from "./db";
import { stripProfileGuidance } from "./model-profile-legacy";

const { modelGuidance: modelGuidanceTable, modelGuidanceLegacy: modelGuidanceLegacyTable, modelProfiles } = schema;
const NOTE_FIELDS = ["speed", "capability", "bestUse"] as const;
type NoteField = (typeof NOTE_FIELDS)[number];

/** Whether a stored profile JSON value is an object carrying the obsolete per-profile `modelGuidance` field. */
function hasLegacyGuidance(profile: unknown): profile is { modelGuidance: unknown } {
  return profile !== null && typeof profile === "object" && Object.hasOwn(profile, "modelGuidance");
}

/**
 * Joins distinct notes of one field deterministically. When all of them do not fit `MODEL_GUIDANCE_TEXT_MAX`, the
 * result keeps whole notes and an explicit `(+N more)` count; `migrateModelGuidance` preserves every original profile
 * value in `model_guidance_legacy`, so the omitted notes remain recoverable.
 */
function combineNotes(values: readonly string[]): string {
  if (values.length === 1) return values[0]!;
  const full = values.join("; ");
  if (full.length <= MODEL_GUIDANCE_TEXT_MAX) return full;
  for (let kept = values.length; kept >= 1; kept--) {
    const rest = values.length - kept;
    const head = values.slice(0, kept).join("; ");
    const marker = rest === 0 ? "" : `; … (+${rest} more)`;
    if (head.length + marker.length <= MODEL_GUIDANCE_TEXT_MAX) return head + marker;
  }
  const first = values[0]!;
  const marker = ` … (+${values.length - 1} more)`;
  return `${first.slice(0, Math.max(0, MODEL_GUIDANCE_TEXT_MAX - marker.length - 1))}…${marker}`;
}

/**
 * Merges parsed entry lists in order, combining notes of the same model. Every distinct model is kept: trimming to
 * `MODEL_GUIDANCE_MAX` here would permanently lose legacy notes before the user could review them. New global writes
 * still enforce the bound, so a migrated list over it is explicit in the editor until entries are removed.
 */
function mergeGuidanceLists(lists: readonly (readonly ModelGuidanceEntry[])[]): ModelGuidanceList {
  const order: string[] = [];
  const notes = new Map<string, Record<NoteField, string[]>>();
  for (const entries of lists) {
    for (const entry of entries) {
      let entryNotes = notes.get(entry.model);
      if (!entryNotes) {
        entryNotes = { speed: [], capability: [], bestUse: [] };
        notes.set(entry.model, entryNotes);
        order.push(entry.model);
      }
      for (const field of NOTE_FIELDS) {
        const value = entry[field];
        if (value !== undefined && !entryNotes[field].includes(value)) entryNotes[field].push(value);
      }
    }
  }
  const result: ModelGuidanceList = [];
  for (const model of order) {
    const entryNotes = notes.get(model)!;
    const entry: ModelGuidanceEntry = { model };
    for (const field of NOTE_FIELDS) {
      if (entryNotes[field].length > 0) entry[field] = combineNotes(entryNotes[field]);
    }
    result.push(entry);
  }
  return result;
}

/** Parses the legacy `modelGuidance` arrays of `profiles` in order, skipping and counting invalid stored entries. */
function legacyGuidanceLists(profiles: readonly { profile: unknown }[]): { lists: ModelGuidanceEntry[][]; invalid: number } {
  const lists: ModelGuidanceEntry[][] = [];
  let invalid = 0;
  for (const row of profiles) {
    if (!hasLegacyGuidance(row.profile)) continue;
    const legacy = row.profile.modelGuidance;
    if (!Array.isArray(legacy)) {
      invalid++;
      continue;
    }
    const entries: ModelGuidanceEntry[] = [];
    for (const item of legacy) {
      const parsed = ModelGuidanceEntry.safeParse(item);
      if (parsed.success) entries.push(parsed.data);
      else invalid++;
    }
    if (entries.length > 0) lists.push(entries);
  }
  return { lists, invalid };
}

/**
 * Deterministic consolidation of the `modelGuidance` arrays of `profiles` in the order given (oldest first). Duplicate
 * models merge their notes; conflicting notes of a field are joined deterministically and never silently discarded.
 */
export function consolidateModelGuidance(profiles: readonly { profile: unknown }[]): ModelGuidanceList {
  const { lists, invalid } = legacyGuidanceLists(profiles);
  if (invalid > 0) console.warn(`[model-guidance] ignored ${invalid} invalid legacy guidance entries/values`);
  return mergeGuidanceLists(lists);
}

/** Moves legacy per-profile guidance into `model_guidance` and strips it from stored profiles. Idempotent. */
export function migrateModelGuidance(db: Db): void {
  const rows = db
    .select()
    .from(modelProfiles)
    .orderBy(asc(modelProfiles.createdAt), asc(modelProfiles.id))
    .all();
  if (!rows.some((row) => hasLegacyGuidance(row.profile))) return;
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = row.userId ?? "";
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  db.transaction((tx) => {
    for (const [key, group] of groups) {
      const now = Date.now();
      for (const row of group) {
        if (!hasLegacyGuidance(row.profile)) continue;
        const raw = row.profile.modelGuidance;
        tx.insert(modelGuidanceLegacyTable)
          .values({
            ownerKey: key,
            profileId: row.id,
            guidance: raw === undefined ? null : raw,
            createdAt: row.createdAt,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
      const { lists, invalid } = legacyGuidanceLists(group.map((row) => ({ profile: row.profile })));
      if (invalid > 0) {
        console.warn(
          `[model-guidance] ignored ${invalid} invalid legacy guidance entries/values for owner ${key || "(no user)"} (raw values preserved in model_guidance_legacy)`,
        );
      }
      if (lists.length > 0) {
        const existing = tx.select().from(modelGuidanceTable).where(eq(modelGuidanceTable.ownerKey, key)).get();
        const merged = mergeGuidanceLists(existing ? [existing.guidance, ...lists] : lists);
        if (!existing || JSON.stringify(existing.guidance) !== JSON.stringify(merged)) {
          tx.insert(modelGuidanceTable)
            .values({ ownerKey: key, guidance: merged, updatedAt: now })
            .onConflictDoUpdate({ target: modelGuidanceTable.ownerKey, set: { guidance: merged, updatedAt: now } })
            .run();
        }
      }
      for (const row of group) {
        const stripped = stripProfileGuidance(row.profile);
        if (stripped.changed) {
          tx.update(modelProfiles).set({ profile: stripped.profile }).where(eq(modelProfiles.id, row.id)).run();
        }
      }
    }
  });
}
