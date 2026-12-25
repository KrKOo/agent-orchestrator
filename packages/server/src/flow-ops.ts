// Flow operations shared by the REST handlers (`api/flows.ts`) and the user tools.
import { type FlowListItem, type FlowRow, isBuiltinFlowId, validateFlow } from "@orch/protocol";
import { desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { BUILTIN_FLOW_ROWS, builtinRefusal } from "./builtin-catalog";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import { type Op, opFailure } from "./ops";
import { flowRow } from "./rows";

const { flows } = schema;

type FlowDeps = Pick<AppDeps, "db">;
type FlowRecord = typeof flows.$inferSelect;

/** Stored flows, last updated first, then the built-in ones. */
export function listFlows(deps: FlowDeps): FlowListItem[] {
  return [...deps.db.select().from(flows).orderBy(desc(flows.updatedAt)).all().map(flowRow), ...BUILTIN_FLOW_ROWS];
}

export function getFlow(deps: FlowDeps, id: string): Op<{ flow: FlowListItem }> {
  if (isBuiltinFlowId(id)) {
    const builtin = BUILTIN_FLOW_ROWS.find((b) => b.id === id);
    return builtin ? { ok: true, flow: builtin } : opFailure(404, "Flow not found");
  }
  const row = deps.db.select().from(flows).where(eq(flows.id, id)).get();
  return row ? { ok: true, flow: flowRow(row) } : opFailure(404, "Flow not found");
}

/** The stored flow `action` is meant for; built-in ones are refused. */
export function storedFlow(
  deps: FlowDeps,
  id: string,
  action: Parameters<typeof builtinRefusal>[1],
): Op<{ flow: FlowRecord }> {
  const refused = builtinRefusal(id, action);
  if (refused) return opFailure(409, refused);
  const flow = deps.db.select().from(flows).where(eq(flows.id, id)).get();
  return flow ? { ok: true, flow } : opFailure(404, "Flow not found");
}

export function createFlow(deps: FlowDeps, definition: unknown): Op<{ flow: FlowRow }> {
  const v = validateFlow(definition);
  if (!v.ok) return { ok: false, status: 400, body: { errors: v.errors } };
  const now = Date.now();
  const row = deps.db
    .insert(flows)
    .values({ id: ulid(), name: v.flow.name, definition: v.flow, version: 1, createdAt: now, updatedAt: now })
    .returning()
    .get();
  return { ok: true, flow: flowRow(row) };
}

/** Replaces the whole definition; the version goes up. */
export function updateFlow(deps: FlowDeps, id: string, definition: unknown): Op<{ flow: FlowRow }> {
  const existing = storedFlow(deps, id, "changed");
  if (!existing.ok) return existing;
  const v = validateFlow(definition);
  if (!v.ok) return { ok: false, status: 400, body: { errors: v.errors } };
  const row = deps.db
    .update(flows)
    .set({ name: v.flow.name, definition: v.flow, version: existing.flow.version + 1, updatedAt: Date.now() })
    .where(eq(flows.id, id))
    .returning()
    .get();
  return { ok: true, flow: flowRow(row) };
}

export function deleteFlow(deps: FlowDeps, id: string): Op {
  const existing = storedFlow(deps, id, "deleted");
  if (!existing.ok) return existing;
  deps.db.delete(flows).where(eq(flows.id, id)).run();
  return { ok: true };
}

/** A flow the manager created becomes a normal user flow (no task scope). */
export function promoteFlow(deps: FlowDeps, id: string): Op<{ flow: FlowRow }> {
  const existing = storedFlow(deps, id, "promoted");
  if (!existing.ok) return existing;
  if (existing.flow.origin === "user") return opFailure(409, "Flow is already a user flow");
  const row = deps.db.update(flows).set({ origin: "user", taskId: null }).where(eq(flows.id, id)).returning().get();
  return { ok: true, flow: flowRow(row) };
}
