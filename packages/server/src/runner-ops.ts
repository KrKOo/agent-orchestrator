// Runner operations shared by the REST handlers (`api/runners.ts`), the CLI (`main.ts`) and the user tools.
import type { Catalog, CatalogItem, CreateRunnerTokenResponse, FsListResult, ModelEntry, RunnerRow } from "@orch/protocol";
import { and, asc, eq, inArray } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { z } from "zod";
import { schema, type Db } from "./db";
import type { AppDeps } from "./deps";
import { RpcError } from "./hub";
import { type Op, opFailure } from "./ops";
import { ACTIVE_STATUSES, isOnline } from "./scheduler";
import { hashToken } from "./token-hash";

const { runners, runs } = schema;

export const FS_LIST_TIMEOUT_MS = 10_000;

export const CreateRunnerBody = z.object({
  name: z.string().trim().min(1).describe("Display name"),
  labels: z.array(z.string().trim().min(1)).default([]).describe("Labels flows can require (runnerLabels)"),
});

/** Registers a runner with a fresh 32-byte token; only its sha256 is stored, so the token is returned once. */
export function registerRunner(
  db: Db,
  opts: { name: string; labels: string[]; ownerUserId: string | null },
): CreateRunnerTokenResponse {
  const token = randomBytes(32).toString("base64url");
  const runnerId = ulid().toLowerCase();
  db.insert(runners)
    .values({ id: runnerId, name: opts.name, tokenHash: hashToken(token), labels: opts.labels, ownerUserId: opts.ownerUserId })
    .run();
  return { runnerId, token };
}

export function listRunners(deps: Pick<AppDeps, "db" | "scheduler">): RunnerRow[] {
  const now = Date.now();
  const names = new Map(deps.db.select({ id: runners.id, name: runners.name }).from(runners).all().map((r) => [r.id, r.name]));
  return deps.scheduler.runnerStates().map((s) => ({
    id: s.id,
    name: names.get(s.id) ?? s.id,
    labels: s.labels,
    ownerUserId: s.ownerUserId,
    capabilities: s.capabilities,
    lastSeenAt: s.lastSeenAt,
    online: isOnline(s, now),
    // Assistant runs are private chats; no list shows them.
    runningJobs: s.running - s.assistants,
  }));
}

/** Skills/commands/models advertised by online runners, merged by name/id and tagged with the runners offering them. */
export function buildCatalog(rows: RunnerRow[]): Catalog {
  const merge = (pick: (r: RunnerRow) => { name: string; description: string }[]): CatalogItem[] => {
    const byName = new Map<string, CatalogItem>();
    for (const r of rows) {
      if (!r.online) continue;
      for (const e of pick(r)) {
        const item = byName.get(e.name);
        if (item) item.runnerIds.push(r.id);
        else byName.set(e.name, { name: e.name, description: e.description, runnerIds: [r.id] });
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  };
  const models = new Map<string, ModelEntry>();
  // rows arrive ordered by runner id (scheduler.runnerStates sorts by runners.id), so first-writer-wins is deterministic.
  for (const r of rows) {
    if (!r.online) continue;
    for (const m of r.capabilities?.models ?? []) if (!models.has(m.id)) models.set(m.id, m);
  }
  return {
    skills: merge((r) => r.capabilities?.skills ?? []),
    commands: merge((r) => r.capabilities?.commands ?? []),
    models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** The catalog as of now: `GET /api/catalog` and the model list of Matrix task drafts. */
export function currentCatalog(deps: Pick<AppDeps, "db" | "scheduler">): Catalog {
  return buildCatalog(listRunners(deps));
}

/** Runs the runner holds, assistant runs included. */
function heldRuns(db: Db, id: string) {
  return db
    .select({ id: runs.id, role: runs.role, createdBy: runs.createdBy })
    .from(runs)
    .where(and(eq(runs.runnerId, id), inArray(runs.status, [...ACTIVE_STATUSES])))
    .orderBy(asc(runs.id))
    .all();
}

/** Queued runs nothing but this runner can resume. */
function pinnedRuns(db: Db, id: string): { id: string }[] {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.resumeRunnerId, id), eq(runs.status, "queued")))
    .orderBy(asc(runs.id))
    .all();
}

/**
 * What `deleteRunner` ends: ids of the runs the runner holds and of the queued runs pinned to it, and whether the
 * assistant of `userId` runs there. Other users' chats stay private: nothing here tells of them.
 */
export function runnerDependents(deps: Pick<AppDeps, "db">, id: string, userId: string | null): { held: string[]; queued: string[]; ownChat: boolean } {
  const held = heldRuns(deps.db, id);
  return {
    held: held.filter((r) => r.role !== "assistant").map((r) => r.id),
    queued: pinnedRuns(deps.db, id).map((r) => r.id),
    ownChat: held.some((r) => r.role === "assistant" && r.createdBy === userId),
  };
}

/**
 * Deletes a runner permanently: removing the row revokes its token. Runs it holds are cancelled on the runner and
 * failed here; queued runs pinned to it fail too, since nothing else can resume them.
 * Everything up to the row delete runs synchronously (no await) so a scheduler `kick()` cannot interleave and
 * misreport these runs as `runner_lost`; `terminate` opens its own transaction, so no outer one is used.
 */
export function deleteRunner(deps: Pick<AppDeps, "db" | "hub" | "runs" | "scheduler">, id: string): Op {
  const { db, hub } = deps;
  if (!db.select({ id: runners.id }).from(runners).where(eq(runners.id, id)).get()) return opFailure(404, "Runner not found");
  for (const run of heldRuns(db, id)) {
    hub.sendToRunner(id, { t: "job.cancel", runId: run.id });
    deps.runs.terminate(run.id, "failed", "runner_deleted");
  }
  for (const run of pinnedRuns(db, id)) deps.runs.terminate(run.id, "failed", "resume_runner_deleted");
  db.delete(runners).where(eq(runners.id, id)).run();
  // Frames are ordered on the socket, so the runner sees every `job.cancel` before this close.
  hub.disconnectRunner(id, 4401, "runner deleted");
  deps.scheduler.kick();
  return { ok: true };
}

/** Subdirectories of `path` on the runner's host; `""` lists its allowed roots. */
export async function listRunnerDirectory(
  deps: Pick<AppDeps, "db" | "hub">,
  id: string,
  path: string,
): Promise<Op<{ listing: FsListResult }>> {
  if (!deps.db.select({ id: runners.id }).from(runners).where(eq(runners.id, id)).get()) return opFailure(404, "Runner not found");
  try {
    return { ok: true, listing: await deps.hub.rpc(id, "fs.list", { path }, FS_LIST_TIMEOUT_MS) };
  } catch (err) {
    if (!(err instanceof RpcError)) throw err;
    if (err.kind === "timeout") return opFailure(504, err.message);
    if (err.kind === "offline") return opFailure(404, "Runner offline");
    return opFailure(400, err.message);
  }
}
