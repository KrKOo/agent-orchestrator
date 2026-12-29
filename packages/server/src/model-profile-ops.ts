// Model profile operations shared by the REST handlers (`api/model-profiles.ts`) and the user tools. Every one takes the
// owner: another user's profile is answered like one that does not exist. bun:sqlite transactions are synchronous, so
// the one default per owner needs no database constraint.
import type { ModelProfileBody, ModelProfileRow } from "@orch/protocol";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { stripProfileGuidance } from "./model-profile-legacy";
import { type Op, opFailure } from "./ops";

const { modelProfiles } = schema;

type ProfileDeps = Pick<AppDeps, "db">;

/** `userId = NULL` is never true in SQL; null owns the profiles made with `auth.mode === "none"`. */
const ownedBy = (userId: string | null) => (userId === null ? isNull(modelProfiles.userId) : eq(modelProfiles.userId, userId));
const own = (userId: string | null, id: string) => and(eq(modelProfiles.id, id), ownedBy(userId));
/** ULIDs of the same millisecond are in no order; SQLite's row ids are. */
const OLDEST_FIRST = [asc(modelProfiles.createdAt), sql`rowid`];
const notFound = () => opFailure(404, "Model profile not found");

function profileRow(r: typeof modelProfiles.$inferSelect): ModelProfileRow {
  return { id: r.id, ...stripProfileGuidance(r.profile).profile, isDefault: r.isDefault, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

/** The profiles of `userId`, oldest first. */
export function listModelProfiles(deps: ProfileDeps, userId: string | null): ModelProfileRow[] {
  return deps.db
    .select()
    .from(modelProfiles)
    .where(ownedBy(userId))
    .orderBy(...OLDEST_FIRST)
    .all()
    .map(profileRow);
}

export function getModelProfile(deps: ProfileDeps, userId: string | null, id: string): Op<{ profile: ModelProfileRow }> {
  const row = deps.db.select().from(modelProfiles).where(own(userId, id)).get();
  return row ? { ok: true, profile: profileRow(row) } : notFound();
}

/** The first profile of a user becomes their default. */
export function createModelProfile(deps: ProfileDeps, userId: string | null, profile: ModelProfileBody): ModelProfileRow {
  const clean = stripProfileGuidance(profile).profile;
  return deps.db.transaction((tx) => {
    const isDefault = tx.select({ id: modelProfiles.id }).from(modelProfiles).where(ownedBy(userId)).get() === undefined;
    const now = Date.now();
    return profileRow(tx.insert(modelProfiles).values({ id: ulid(), userId, profile: clean, isDefault, createdAt: now, updatedAt: now }).returning().get());
  });
}

/** Replaces the whole profile. Tasks created with it keep their copy. */
export function updateModelProfile(
  deps: ProfileDeps,
  userId: string | null,
  id: string,
  profile: ModelProfileBody,
): Op<{ profile: ModelProfileRow }> {
  const clean = stripProfileGuidance(profile).profile;
  const row = deps.db.update(modelProfiles).set({ profile: clean, updatedAt: Date.now() }).where(own(userId, id)).returning().get();
  return row ? { ok: true, profile: profileRow(row) } : notFound();
}

/** Deletes a profile; when it was the default, the oldest one left takes over. */
export function deleteModelProfile(deps: ProfileDeps, userId: string | null, id: string): Op {
  return deps.db.transaction((tx) => {
    const deleted = tx.delete(modelProfiles).where(own(userId, id)).returning().get();
    if (!deleted) return notFound();
    if (deleted.isDefault) {
      const next = tx
        .select({ id: modelProfiles.id })
        .from(modelProfiles)
        .where(ownedBy(userId))
        .orderBy(...OLDEST_FIRST)
        .get();
      if (next) makeDefault(tx, userId, next.id);
    }
    return { ok: true };
  });
}

export function setDefaultModelProfile(deps: ProfileDeps, userId: string | null, id: string): Op<{ profile: ModelProfileRow }> {
  return deps.db.transaction((tx) => {
    if (!tx.select({ id: modelProfiles.id }).from(modelProfiles).where(own(userId, id)).get()) return notFound();
    return { ok: true, profile: profileRow(makeDefault(tx, userId, id)) };
  });
}

function makeDefault(tx: Tx, userId: string | null, id: string): typeof modelProfiles.$inferSelect {
  tx.update(modelProfiles).set({ isDefault: false }).where(ownedBy(userId)).run();
  return tx.update(modelProfiles).set({ isDefault: true }).where(own(userId, id)).returning().get()!;
}
