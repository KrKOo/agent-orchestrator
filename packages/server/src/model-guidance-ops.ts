// Global model guidance shared by every model profile of one owner. The ownership rules are the same as
// `model-profile-ops.ts`: another user's guidance is read or replaced only for its own owner, and auth mode `none`
// has its own ownerless row.
import type { LegacyModelGuidanceRow, ModelGuidance, ModelGuidanceList } from "@orch/protocol";
import { and, asc, eq, gt, or } from "drizzle-orm";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import { opFailure, type Op } from "./ops";

const { modelGuidance, modelGuidanceLegacy } = schema;

type GuidanceDeps = Pick<AppDeps, "db">;

/** Legacy rows returned per page, and the room each row's raw guidance value may take in a response. */
export const LEGACY_GUIDANCE_PAGE_LIMIT = 20;
export const LEGACY_GUIDANCE_ROW_ROOM = 2_000;

/** Document source of one legacy row for cut markers and `read_text`. */
export const legacyGuidanceSource = (profileId: string) => `model-guidance-legacy/${encodeURIComponent(profileId)}`;

function legacyRow(row: typeof modelGuidanceLegacy.$inferSelect): LegacyModelGuidanceRow {
  return { profileId: row.profileId, guidance: row.guidance, createdAt: row.createdAt, updatedAt: row.updatedAt };
}

export function getModelGuidance(deps: GuidanceDeps, userId: string | null): ModelGuidanceList {
  // `userId = null` (auth.mode none) has its own row, distinct from every login.
  const row = deps.db.select().from(modelGuidance).where(eq(modelGuidance.ownerKey, userId ?? "")).get();
  return row ? row.guidance.map((entry) => ({ ...entry })) : [];
}

/** Raw legacy per-profile guidance of `userId`, oldest profile first; read-only recovery data. */
export function getLegacyModelGuidance(deps: GuidanceDeps, userId: string | null): LegacyModelGuidanceRow[] {
  return deps.db
    .select()
    .from(modelGuidanceLegacy)
    .where(eq(modelGuidanceLegacy.ownerKey, userId ?? ""))
    .orderBy(asc(modelGuidanceLegacy.createdAt), asc(modelGuidanceLegacy.profileId))
    .all()
    .map(legacyRow);
}

/** One legacy row of `userId`, or undefined when it is not theirs. */
export function getLegacyModelGuidanceRow(
  deps: GuidanceDeps,
  userId: string | null,
  profileId: string,
): LegacyModelGuidanceRow | undefined {
  const row = deps.db
    .select()
    .from(modelGuidanceLegacy)
    .where(and(eq(modelGuidanceLegacy.ownerKey, userId ?? ""), eq(modelGuidanceLegacy.profileId, profileId)))
    .get();
  return row ? legacyRow(row) : undefined;
}

/** One page of the caller's raw legacy guidance, oldest first, with a cursor for the next page. */
export function listLegacyModelGuidance(
  deps: GuidanceDeps,
  userId: string | null,
  after: string | undefined,
): Op<{ rows: LegacyModelGuidanceRow[]; more: boolean }> {
  const ownerKey = userId ?? "";
  let where = eq(modelGuidanceLegacy.ownerKey, ownerKey);
  if (after !== undefined) {
    const cursor = deps.db
      .select({ createdAt: modelGuidanceLegacy.createdAt })
      .from(modelGuidanceLegacy)
      .where(and(eq(modelGuidanceLegacy.ownerKey, ownerKey), eq(modelGuidanceLegacy.profileId, after)))
      .get();
    if (!cursor) return opFailure(400, "after: there is no such legacy model guidance entry (anymore); start again without after");
    const nextWhere = and(
      eq(modelGuidanceLegacy.ownerKey, ownerKey),
      or(
        gt(modelGuidanceLegacy.createdAt, cursor.createdAt),
        and(eq(modelGuidanceLegacy.createdAt, cursor.createdAt), gt(modelGuidanceLegacy.profileId, after)),
      ),
    );
    if (nextWhere) where = nextWhere;
  }
  const rows = deps.db
    .select()
    .from(modelGuidanceLegacy)
    .where(where)
    .orderBy(asc(modelGuidanceLegacy.createdAt), asc(modelGuidanceLegacy.profileId))
    .limit(LEGACY_GUIDANCE_PAGE_LIMIT + 1)
    .all();
  const more = rows.length > LEGACY_GUIDANCE_PAGE_LIMIT;
  return { ok: true, rows: rows.slice(0, LEGACY_GUIDANCE_PAGE_LIMIT).map(legacyRow), more };
}

export function setModelGuidance(deps: GuidanceDeps, userId: string | null, guidance: ModelGuidance): ModelGuidanceList {
  const copy = guidance.map((entry) => ({ ...entry }));
  const now = Date.now();
  deps.db
    .insert(modelGuidance)
    .values({ ownerKey: userId ?? "", guidance: copy, updatedAt: now })
    .onConflictDoUpdate({ target: modelGuidance.ownerKey, set: { guidance: copy, updatedAt: now } })
    .run();
  return copy.map((entry) => ({ ...entry }));
}
